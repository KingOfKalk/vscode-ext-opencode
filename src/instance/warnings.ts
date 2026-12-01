// The warning for a version above the tested range is shown once per version (SPEC-INST-01 AC-3).

/** The part of `vscode.Memento` (`globalState`) that is used. */
export interface Store {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** True the first time for `version`, which it then records under `key`. */
export function firstWarning(store: Store, key: string, version: string): boolean {
  const warned = store.get<string[]>(key, []);
  if (warned.includes(version)) return false;
  void store.update(key, [...warned, version]);
  return true;
}
