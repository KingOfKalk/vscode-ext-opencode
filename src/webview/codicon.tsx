// The icons of the chat editor: VS Code's icon font (codicons), shipped with the extension.
import { type ElementId, elementProps } from './elements';

/**
 * A codicon (the icon font's own `codicon codicon-*` classes); `~spin` spins it. `extra`: a class of
 * the style sheet for it (the chevron of a picker, which the narrow toolbar hides).
 */
export function Codicon({ id, name, extra }: { id: ElementId; name: string; extra?: string }) {
  const [icon, modifier] = name.split('~');
  const classes = ['codicon', `codicon-${icon ?? ''}`];
  if (modifier) classes.push(`codicon-modifier-${modifier}`);
  if (extra) classes.push(extra);
  return <span {...elementProps(id)} class={classes.join(' ')} aria-hidden="true" />;
}
