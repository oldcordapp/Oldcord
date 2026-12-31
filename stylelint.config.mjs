/** @type {import("stylelint").Config} */
export default {
  extends: ['stylelint-config-standard'],
  rules: {
    'selector-class-pattern': [
      '^[a-z][a-zA-Z0-9]*(-[a-zA-Z0-9]+)*$',
      { message: 'Expected class selector to be lowercase-dashed segments (camelCase allowed)' },
    ],
    'no-descending-specificity': null,
  },
};
