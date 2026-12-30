/**
 * The line (zero-based) an offset of a text is on. Found by halves: cutting and splitting the text
 * for each host blocked the server for seconds with a few thousand of them (AFS-569).
 */
export function lineFinder(text: string): (offset: number) => number {
  let starts: number[] | undefined;
  return (offset) => {
    if (!starts) {
      starts = [0];
      for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1))
        starts.push(at + 1);
    }
    let low = 0;
    let high = starts.length;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if ((starts[mid] as number) <= offset) low = mid;
      else high = mid;
    }
    return low;
  };
}
