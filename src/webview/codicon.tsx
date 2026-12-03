// The icons of the chat editor: VS Code's icon font (codicons), shipped with the extension.
import { type ElementId, elementProps } from './elements';

/** A codicon (the icon font's own `codicon codicon-*` classes); `~spin` spins it. */
export function Codicon({ id, name }: { id: ElementId; name: string }) {
  const [icon, modifier] = name.split('~');
  const classes = ['codicon', `codicon-${icon ?? ''}`];
  if (modifier) classes.push(`codicon-modifier-${modifier}`);
  return <span {...elementProps(id)} class={classes.join(' ')} aria-hidden="true" />;
}
