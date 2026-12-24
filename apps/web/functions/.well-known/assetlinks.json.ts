import { androidAppLinks } from "../../lib/android-app-links.mjs";
import type { Env } from "../../lib/session";

export const onRequestGet: PagesFunction<Env> = ({ env }) => androidAppLinks(env.ZEROS_DEPLOY_ENV);
