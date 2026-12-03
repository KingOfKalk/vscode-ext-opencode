// The entry of the webview bundle (dist/webview/main.js): the style sheets and the app.
import '@vscode/codicons/dist/codicon.css';
import './styles/index.css';
import { start } from './app';
import type { WebviewApi } from './state';

declare function acquireVsCodeApi(): WebviewApi;

const root = document.getElementById('root');
if (root) start(acquireVsCodeApi(), root);
