const encoder = new TextEncoder();

/** Twilio's request signature: URL, then each POST field name and value in name order, HMAC-SHA1, base64. */
export async function sign(token: string, url: string, params: Record<string, string> = {}): Promise<string> {
  let text = url;
  for (const name of Object.keys(params).sort()) text += name + params[name];
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(token), { name: "HMAC", hash: "SHA-1" }, false, ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
  return btoa(String.fromCharCode(...mac));
}

/** True if `given` matches the signature of any of the URLs. A missing token or signature never matches. */
export async function verify(
  token: string, urls: string[], params: Record<string, string>, given: string | null,
): Promise<boolean> {
  if (!token || !given) return false;
  let ok = false;
  for (const url of urls) {
    if (sameText(await sign(token, url, params), given)) ok = true;
  }
  return ok;
}

/** Compares every character, so the time taken doesn't show where two secrets differ. */
export function sameText(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ (y[i] ?? 0);
  return diff === 0;
}
