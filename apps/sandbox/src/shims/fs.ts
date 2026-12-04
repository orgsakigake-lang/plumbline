// Browser stand-in for `fs`. @tevm/node imports existsSync/readFileSync at the top level but only calls them for
// a persisted fork checkpoint, which the sandbox never configures (it forks nothing).
export const existsSync = (): boolean => false;
export const readFileSync = (path: string): never => {
  throw new Error(`fs is not available in the browser (readFileSync ${path})`);
};
