// The entry of the webview bundle (dist/webview/main.js): the style sheets and the app.
import '@vscode/codicons/dist/codicon.css';
import './styles/index.css';
import { start } from './app';
import { installDevTools } from './dev';
import type { WebviewApi } from './state';

declare function acquireVsCodeApi(): WebviewApi;

const root = document.getElementById('root');
if (root) start(acquireVsCodeApi(), root);
// The dev build only (SPEC-DIST-06): the release bundle drops this line and everything it names.
if (__DEV__) installDevTools(window, __COLOUR_VARIABLES__);
