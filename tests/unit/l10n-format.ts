// A stand-in for `vscode.l10n.t` in the unit tests: the English text with {0}, {1}, ... filled in.
import type { Translate } from '../../src/instance/messages';

export const format: Translate = (message, ...args) =>
  message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)]));
