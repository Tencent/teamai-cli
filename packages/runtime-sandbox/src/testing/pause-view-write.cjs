// Pause the disposable driver after it creates the checkpoint file and before it writes the first byte.
const fs = require('node:fs');
const path = require('node:path');
const open = fs.promises.open.bind(fs.promises);

fs.promises.open = async (file, ...args) => {
  const handle = await open(file, ...args);

  if (path.basename(String(file)).startsWith('view.json')) {
    fs.writeFileSync(path.join(process.env.FAKE_VERCEL_STATE, 'writing-view'), '');
    await new Promise(() => {});
  }

  return handle;
};
