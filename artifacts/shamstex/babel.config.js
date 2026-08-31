module.exports = function (api) {
  api.cache(true);
  const isProduction = process.env.NODE_ENV === "production" || process.env.EAS_BUILD === "true";
  return {
    presets: [["babel-preset-expo", { unstable_transformImportMeta: true }]],
    // react-native-draggable-flatlist relies on Reanimated 4 worklets.
    // This plugin must remain last for Android release builds.
    plugins: [
      ...(isProduction
        ? [["transform-remove-console", { exclude: ["error", "warn"] }]]
        : []),
      "react-native-worklets/plugin",
    ],
  };
};
