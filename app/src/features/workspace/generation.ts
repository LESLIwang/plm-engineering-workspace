 
export type Generation = {
  /** 作废此前所有在途请求，返回新代际号 */
  bump: () => number;
  /** 当前代际号；请求发出时记下 */
  token: () => number;
  isCurrent: (token: number) => boolean;
};

export function createGeneration(): Generation {
  let value = 0;
  return {
    bump: () => { value += 1; return value; },
    token: () => value,
    isCurrent: (token: number) => token === value,
  };
}
