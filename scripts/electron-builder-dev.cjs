module.exports = () => {
  if (process.env.ZEROS_CHANNEL !== "dev") throw new Error("This package requires ZEROS_CHANNEL=dev");
  return {
    extends: "electron-builder.yml",
    appId: "com.zeros.dev",
    productName: "Zeros Dev",
    publish: null,
    directories: { output: ".tmp/dev-desktop" },
    // A target array would append to the inherited DMG and ZIP targets.
    mac: { icon: "build/icons/icon-dev.icns", target: "dir" },
  };
};
