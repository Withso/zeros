import { handleMarketingRequest, type AssetFetcher } from "../edge/pages.mjs";

interface MarketingContext {
  request: Request;
  env: { ASSETS: AssetFetcher; APP_ORIGIN?: string };
}

export const onRequest = ({ request, env }: MarketingContext): Promise<Response> =>
  handleMarketingRequest(request, { assets: env.ASSETS, appOrigin: env.APP_ORIGIN });
