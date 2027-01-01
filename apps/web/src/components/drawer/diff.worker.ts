import { indexDiff } from './diffIndex';

self.onmessage = ({ data }: MessageEvent<string>) => {
  const index = indexDiff(data);
  self.postMessage(index, {
    transfer: [index.offsets.buffer, index.before.buffer, index.after.buffer, index.left.buffer, index.right.buffer],
  });
};
