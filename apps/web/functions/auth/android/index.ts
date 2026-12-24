import { beginWorkOSPhoneAuthorization } from "../../../lib/workos-desktop-authorization.mjs";
import type { Env } from "../../../lib/session";

export const onRequestGet: PagesFunction<Env> = ({ request, env }) =>
  beginWorkOSPhoneAuthorization("android", request, env);
