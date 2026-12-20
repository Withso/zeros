import { Plus } from "lucide-react";

import { Button } from "../../shared/ui/primitives/button";
import { ACCENT_COLORS, AVATAR_COLORS, BotAvatar, type BotAvatarConfig } from "./avatar";

const SLEEPING_CLOVER: BotAvatarConfig = {
  version: 1, type: "clover", color: AVATAR_COLORS[0], shading: "fabric",
  eyeShape: "cute", blush: false, hat: "none", accessory: ACCENT_COLORS[0], glasses: "none", frame: ACCENT_COLORS[0],
};

/** No Bots yet: a sleeping avatar, the title and New Bot. */
export function BotsEmpty({ onNew }: { onNew: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 py-12 text-center" data-bots-empty="">
      <span className="bg-bg2 inline-flex size-14 items-center justify-center rounded-2xl">
        <BotAvatar avatar={SLEEPING_CLOVER} size={44} motion="sleeping" />
      </span>
      <h2 className="text-fg1 m-0 text-sm leading-5 font-semibold">No Bots yet</h2>
      <Button type="button" variant="primary" onClick={onNew}>
        <Plus strokeWidth={1.5} />
        New Bot
      </Button>
    </div>
  );
}
