/** Where the app button goes when the signed door key is refused. */
export function entryFailurePath(error: string | undefined): "/login" | "/register" {
  return error === "signed_out" ? "/login" : "/register";
}
