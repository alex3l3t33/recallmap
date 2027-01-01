export default {
  plugins: ["stylelint-no-unsupported-browser-features"],
  rules: {
    "declaration-no-important": true,
    // These desktop runtime targets reproduce the compatibility findings on the published 0.3.4 stylesheet.
    "plugin/no-unsupported-browser-features": [true, {
      browsers: ["Chrome 142", "Chrome 144", "Chrome 146", "Chrome 148"],
      ignorePartialSupport: false,
    }],
  },
};
