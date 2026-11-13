const shared = require("./shared.cjs");
const viaComment = require("./comment.cjs");
const viaString = require("./string.cjs");
const mixed = require("./mixed.cjs");

module.exports = {
  sameViaComment: viaComment.shared === shared,
  sameViaString: viaString.shared === shared,
  sameViaMixed: mixed.shared === shared,
  // Evaluated only when read, so a failure here leaves the other values readable.
  get computedValue() {
    return require("./computed.cjs").value;
  },
  get computedTemplateValue() {
    return require("./computed-template.cjs").value;
  },
  get nestedBindingValue() {
    return require("./nested-binding.cjs").value;
  },
  get nestedForms() {
    return require("./nested-forms.cjs");
  },
  get computedAfterReturnValue() {
    return require("./computed-return.cjs").value;
  },
};
