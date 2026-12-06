// The entry of the E2E bundle with fake completion sources (#164): the real app, its style sheets
// and the fake sources of completion-sources.ts, built by tests/e2e/global-setup.ts into
// dist/webview-e2e. The release bundle (src/webview/main.tsx) has no source; the fixtures that
// show the completion popup open this one (`bundle: 'completion'`).
import '@vscode/codicons/dist/codicon.css';
import '../../../src/webview/styles/index.css';
import { start } from '../../../src/webview/app';
import type { WebviewApi } from '../../../src/webview/state';
import { fakeSources } from './completion-sources';

declare function acquireVsCodeApi(): WebviewApi;

const root = document.getElementById('root');
if (root) start(acquireVsCodeApi(), root, { sources: () => fakeSources() });
