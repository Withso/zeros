import { Button } from "../../shared/ui";
import { SheetClose, SheetFooter } from "../../shared/ui/primitives/sheet";

export function ProviderDrawerFooter({
  disabled,
  saving,
}: {
  disabled: boolean;
  saving: boolean;
}) {
  return (
    <SheetFooter className="border-border1 bg-bg1 sticky bottom-0 shrink-0 flex-row justify-end border-t">
      <SheetClose asChild>
        <Button type="button" variant="ghost">
          Cancel
        </Button>
      </SheetClose>
      <Button
        type="submit"
        variant="primary"
        disabled={disabled}
        loading={saving}
      >
        Save provider
      </Button>
    </SheetFooter>
  );
}
