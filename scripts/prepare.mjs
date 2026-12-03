if (process.env.CI) {
  console.log("Skipping Git hook installation in CI.");
} else {
  await import("./install-hooks.mjs");
}
