// Both OAuth flows use Gauntlet's isolated OpenCode store.
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Terminal from "effect/Terminal"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import { ConnectionState, Host, PasteResult, type SignInAttempt, type SignInProvider, SignInStatus } from "../host/host.ts"
import { progress } from "./progress.ts"

export class LoginError extends Schema.TaggedError<
  LoginError,
  { readonly brand: unique symbol }
>()("LoginError", {
  reason: Schema.String,
}) {}

// OpenCode's own sign-in loop checks the attempt every half second; the
// attempt lives in this process's Host, so a check is an in-memory read.
const STATUS_INTERVAL = "500 millis"

const awaitSettled = Effect.fn("Login.awaitSettled")(function* (attempt: SignInAttempt) {
  return yield* attempt.status.pipe(
    Effect.repeat({
      schedule: Schedule.spaced(STATUS_INTERVAL),
      until: (status: SignInStatus) => !SignInStatus.$is("Pending")(status),
    }),
  )
})

// The browser's redirect reaches a callback on this Machine's loopback, so a
// browser elsewhere (Tailscale, SSH) cannot deliver it: pasting the URL it
// was redirected to hands the code over instead. A rejected or failed paste
// asks again while the attempt is still pending; once it has settled, the
// status wait reports how. A Host that cannot report the attempt is broken,
// and fails the login.
const pasteRedirect = Effect.fn("Login.pasteRedirect")(function* (attempt: SignInAttempt) {
  const terminal = yield* Terminal.Terminal

  while (true) {
    yield* progress("if the browser can't reach this machine, paste the URL it was redirected to:")
    const pasted = (yield* terminal.readLine).trim()

    if (pasted === "") continue

    const result = yield* attempt.paste(pasted).pipe(
      Effect.catchTag("HostError", (failure) =>
        attempt.status.pipe(
          Effect.mapBoth({
            onFailure: () => failure,
            onSuccess: (status): PasteResult =>
              SignInStatus.$is("Pending")(status)
                ? PasteResult.Rejected({ reason: failure.reason })
                : PasteResult.Accepted(),
          }),
        )),
    )

    if (PasteResult.$is("Accepted")(result)) return
    yield* progress(`that URL was not accepted — ${result.reason}`)
  }
})

const describeClaude = ConnectionState.$match({
  Connected: () => "Claude Seats use the installed `claude` login",
  NeedsAuth: (state) => `Claude Seats need \`claude\`: ${state.message}`,
  NotConnected: () => "Claude Seats are not connected",
})

const executeLogin = Effect.fn("Login.run")(function* (provider: SignInProvider) {
  const host = yield* Host
  const attempt = yield* host.startSignIn(provider)
  yield* Effect.addFinalizer(() => attempt.cancel)
  yield* progress(attempt.instructions)
  yield* progress(attempt.url)

  const settled = attempt.acceptsRedirect
    ? yield* Effect.raceFirst(
      awaitSettled(attempt),
      pasteRedirect(attempt).pipe(Effect.andThen(Effect.never)),
    )
    : yield* awaitSettled(attempt)

  const command = provider === "opencode" ? "gauntlet login opencode" : "gauntlet login"
  const expired = () => Effect.fail(LoginError.make({ reason: `the sign-in expired — run \`${command}\` again` }))

  yield* SignInStatus.$match(settled, {
    Failed: (status) => Effect.fail(LoginError.make({ reason: status.message })),
    Expired: expired,
    Pending: expired,
    Complete: () => Effect.void,
  })

  if (provider === "opencode") return yield* Console.log("signed in to OpenCode")

  yield* Console.log("signed in to ChatGPT")

  // Sign-in has succeeded; a Claude status that can't be read is only reported.
  const claude = yield* host.connection("claude-agent").pipe(
    Effect.map(describeClaude),
    Effect.catchTag("HostError", (failure) => Effect.succeed(`Claude status unavailable — ${failure.reason}`)),
  )

  yield* Console.log(claude)
}, Effect.scoped)

export const loginCommand = Command.make(
  "login",
  {
    provider: Argument.Literals("provider", ["chatgpt", "opencode"]).pipe(
      Argument.withDescription("chatgpt (default) or opencode"),
      Argument.withDefault("chatgpt"),
    ),
  },
  ({ provider }) =>
    executeLogin(provider).pipe(
      Effect.catchTags({
        HostError: (failure) => LoginError.make({ reason: failure.reason }),
        QuitError: () => LoginError.make({ reason: "sign-in cancelled" }),
      }),
    ),
).pipe(
  Command.withDescription(
    "Sign in to ChatGPT (default) or OpenCode for Go using Gauntlet's own store",
  ),
)
