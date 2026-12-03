// Stylelint for the style sheets of the chat editor (src/webview/styles, SPEC-CHAT-17): no px value
// but the tokens, 1px borders and focus outlines; colours only from --vscode-* variables; a fixed
// order of properties (stylelint-order). tests/webview/styles.test.ts scans for colours as well.

/** The colour functions of CSS Color 4 and 5: a colour comes from a --vscode-* variable instead. */
const COLOR_FUNCTIONS = [
  'rgb',
  'rgba',
  'hsl',
  'hsla',
  'hwb',
  'lab',
  'lch',
  'oklab',
  'oklch',
  'color',
  'color-mix',
  'light-dark',
];

/** The order of properties: position, layout, box, border, background, text, the rest. */
const PROPERTY_ORDER = [
  // Position
  'position',
  'inset',
  'top',
  'right',
  'bottom',
  'left',
  'z-index',
  // Layout
  'box-sizing',
  'display',
  'flex',
  'flex-direction',
  'flex-wrap',
  'grid-template-rows',
  'grid-template-columns',
  'grid-column',
  'gap',
  'align-items',
  'justify-content',
  'justify-self',
  // Box
  'width',
  'min-width',
  'max-width',
  'height',
  'min-height',
  'max-height',
  'margin',
  'margin-block',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'overflow',
  'overflow-x',
  'overflow-y',
  'overflow-anchor',
  // Border and outline
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-collapse',
  'border-radius',
  'outline',
  'outline-offset',
  // Background
  'background',
  // Text
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'line-height',
  'text-align',
  'vertical-align',
  'white-space',
  'overflow-wrap',
  'text-overflow',
  'text-decoration',
  'text-transform',
  // The rest
  'opacity',
  'clip-path',
  'scroll-behavior',
  'transform',
  'transition',
  'animation',
  'cursor',
  'resize',
];

/** @type {import('stylelint').Config} */
export default {
  plugins: ['stylelint-order'],
  rules: {
    // Mistakes.
    'block-no-empty': true,
    'color-no-invalid-hex': true,
    'declaration-block-no-duplicate-properties': true,
    'no-duplicate-selectors': true,
    'property-no-unknown': true,
    'unit-no-unknown': true,
    'selector-pseudo-class-no-unknown': true,

    // Colours only from --vscode-* variables: no hex, named or functional colour, and no var() of
    // another custom property than the --vscode-* ones and the tokens, which hold no colour.
    'color-no-hex': true,
    'color-named': 'never',
    'function-disallowed-list': COLOR_FUNCTIONS,
    'custom-property-pattern': [
      '^(oc-[a-z0-9-]+|vscode-[A-Za-z0-9-]+)$',
      { message: 'Tokens are named --oc-*; other custom properties are --vscode-*' },
    ],

    'declaration-property-value-disallowed-list': [
      {
        // No px but in the tokens, borders and outlines ...
        '/^(?!--oc-|border|outline)/': ['/\\d(\\.\\d+)?px/'],
        // ... and there only 1px (a focus outline is offset by -1px).
        '/^(border|outline)/': ['/(?<![\\d.])(?!1px\\b)\\d*\\.?\\d+px/'],
        '/.*/': ['/var\\(\\s*--(?!vscode-|oc-)/'],
      },
      { message: (property, value) => `"${property}: ${value}": use a token or --vscode-*` },
    ],

    // Classes are ours (`oc-`), the icon font's or highlight.js's; no rule selects an element ID
    // (docs/ui-elements.md).
    'selector-class-pattern': [
      '^(oc-[a-z0-9-]+|hljs-[a-z_]+(-[a-z_]+)*|vscode-[a-z-]+)$',
      { message: 'Classes are prefixed oc- (docs/ui-elements.md)' },
    ],
    'selector-attribute-name-disallowed-list': ['data-oc-id'],

    // A fixed order: custom properties, declarations, nested rules; properties by PROPERTY_ORDER.
    'order/order': ['custom-properties', 'declarations', 'rules', 'at-rules'],
    'order/properties-order': [PROPERTY_ORDER, { unspecified: 'bottomAlphabetical' }],
  },
};
