import { toast } from "../../shared/ui/primitives/elements";

/** Copy text and say so: "Copied link", or why it could not be copied. */
export function copyWithToast(text: string, what: string) {
  void navigator.clipboard
    .writeText(text)
    .then(() => toast.success(`Copied ${what}`))
    .catch(() => toast.error(`Couldn’t copy the ${what}`));
}
