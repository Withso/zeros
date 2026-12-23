/** Carries what Zeros signed to Relay. Apart from the rest of Relay's code, which main never loads. */
export function issuerPost(origin: string, path: "/issuer/reserve" | "/issuer/remove", signed: { body: string; proof: string }, signal?: AbortSignal) {
  return fetch(origin + path, {
    method: "POST", redirect: "error", body: signed.body, signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]),
    headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": signed.proof },
  });
}
