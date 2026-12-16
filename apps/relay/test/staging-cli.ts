import { runStage } from "./staging-deploy";
const [mode, ...extra] = process.argv.slice(2);
if (
  extra.length ||
  (mode !== "--local" &&
    mode !== "--dry-run" &&
    mode !== "--preflight" &&
    mode !== "--live")
) {
  console.error("Choose --local, --dry-run, --preflight or --live");
  process.exitCode = 2;
} else {
  runStage(mode, process.env).then(
    (result) => console.info(JSON.stringify(result)),
    () => {
      console.error(
        "Relay staging did not complete. Verify dedicated access and the staging Worker state.",
      );
      process.exitCode = 1;
    },
  );
}
