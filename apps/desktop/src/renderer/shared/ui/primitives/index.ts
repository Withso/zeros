// Public barrel for the shared component primitives. Consumers should prefer
// this entrypoint over deep imports when they need several primitives.

export { Button, buttonVariants, type ButtonProps } from "./button";
export {
  IconButton,
  IconButtonSizeContext,
  type IconButtonProps,
  type IconButtonSize,
} from "./icon-button";
export {
  PanelHeader,
  PanelHeaderActions,
  PanelHeaderTitle,
  type PanelHeaderProps,
} from "./panel-header";
export { LIST_ROW_GROUP_FOCUS, LIST_ROW_IN_GROUP, ListRow, ListRowGroup, type ListRowGroupProps, type ListRowProps } from "./list-row";
export { Pill, type PillProps } from "./pill";
export { TruncateStart } from "./truncate-start";
export { Input, inputVariants, type InputProps } from "./input";
export { Textarea } from "./textarea";
export { CodeTextarea, type CodeTextareaProps } from "./code-textarea";
export { Label } from "./label";
export { Checkbox, type CheckboxProps, type CheckedState } from "./checkbox";
export { Badge, badgeVariants, type BadgeProps } from "./badge";
export { RadioGroup, RadioGroupItem } from "./radio-group";
export { ChoiceGroup, ChoiceTile, ChoiceSwatch, ChoiceChip } from "./choice-group";
export { SegmentedControl, type SegmentedControlProps, type SegmentedOption } from "./segmented-control";
export {
  SIDE_DRAWER_FULL_BELOW,
  SideDrawer,
  SideDrawerBody,
  SideDrawerFooter,
  SideDrawerHeader,
  sideDrawerMode,
  type SideDrawerMode,
  type SideDrawerProps,
} from "./side-drawer";
export { Separator } from "./separator";
export { ButtonShortcut, Kbd } from "./kbd";
export { Tile } from "./tile";
export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogTrigger,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from "./dialog";
export {
  Popover,
  PopoverTrigger,
  PopoverClose,
  PopoverContent,
  PopoverAnchor,
  PopoverOutlet,
  usePopoverOpenControl,
} from "./popover";
export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuGroup,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuRadioGroup,
} from "./dropdown-menu";
export {
  Tooltip,
  TooltipRoot,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
} from "./tooltip";
export { Tabs, TabsList, TabsTrigger, TabsContent } from "./tabs";
export {
  TOOLBAR_SURFACE,
  Toolbar,
  ToolbarSeparator,
  ToolbarText,
  type ToolbarProps,
} from "./toolbar";
export {
  SplitButton,
  splitButtonClasses,
  type SplitButtonProps,
  type SplitButtonSize,
  type SplitButtonVariant,
} from "./split-button";
export { ScrollArea, ScrollBar } from "./scroll-area";
export { Switch } from "./switch";
export { Slider } from "./slider";
export { Avatar, AvatarImage, AvatarFallback } from "./avatar";
export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
} from "./sheet";

// Supporting primitives used by the prompt input and other composite controls.
export { HoverCard, HoverCardTrigger, HoverCardContent } from "./hover-card";
export {
  ZerosSpinner,
  type ZerosSpinnerProps,
} from "@/renderer/shared/ui/loading";
export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  SELECT_CHEVRON,
  selectTriggerClassName,
} from "./select";
export {
  FIELD_BOX,
  FIELD_FOCUS,
  FIELD_INVALID,
  Field,
  type FieldProps,
} from "./field";
export {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
  InputGroupTextarea,
} from "./input-group";

// Command (cmdk-based combobox) and Sidebar composition primitives.
export {
  Command,
  CommandDialog,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandShortcut,
  CommandSeparator,
} from "./command";

// Chat-surface visual primitives.
export * from "./elements";
