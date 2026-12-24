// The Android apps that may open this deployment's addresses, by channel. Android and its browsers read the statement
// before they hand the answer of a sign-in to an app, so a missing fingerprint ends sign-in on the phones it is for.
// Google Play signs with one key for Android 16 and older, and with a pair of others from Android 17 on.
const APPS = Object.freeze({
  alpha: {
    package: "build.zeros.android.alpha",
    fingerprints: [
      // Android 17 and newer: the classical key, then the post-quantum one.
      "78:0A:D5:30:66:14:0D:EE:B0:B4:68:06:61:27:AE:A5:94:C7:5E:87:FE:3F:00:E7:92:FA:6A:07:BE:6D:25:78",
      "6D:0F:8C:4B:90:FC:0A:79:CE:49:1A:FC:98:5A:BD:07:6B:32:AF:E3:DD:8B:88:85:9E:9C:8F:D8:86:28:0F:75",
      // Android 16 and older.
      "3B:5C:6A:7C:57:5D:DB:A7:42:EA:3C:49:DD:43:DE:EA:0E:82:6D:CB:C3:9F:D3:B1:FE:3B:FC:7D:23:0D:16:C7",
    ],
  },
});

/** The Digital Asset Links statement of this deployment. A channel without an Android app has none. */
export function androidAppLinks(environment) {
  const channel = (environment ?? "").trim();
  if (!Object.hasOwn(APPS, channel)) return new Response("Not found", { status: 404 });
  const app = APPS[channel];
  const statement = {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: { namespace: "android_app", package_name: app.package, sha256_cert_fingerprints: app.fingerprints },
  };
  return Response.json([statement], { headers: { "Cache-Control": "public, max-age=3600" } });
}
