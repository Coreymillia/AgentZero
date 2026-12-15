const {
  ensureToken,
  getBrowserUrls,
  getTokenPath,
  rotateToken,
} = require('./auth-token');

const args = process.argv.slice(2);
const rotate = args.includes('--rotate');
const token = rotate ? rotateToken() : ensureToken();
const port = Number(process.env.PORT || 3000);
const urls = getBrowserUrls(port);

if (rotate) {
  console.log('Rotated AgentZero browser token.');
} else {
  console.log('AgentZero browser token:');
}
console.log(token);
console.log(`Token file: ${getTokenPath()}`);
console.log('');
console.log('Browser URLs:');
for (const url of urls) {
  console.log(`  ${url}`);
}
console.log('');
console.log('Open a URL in the browser and enter the token on the sign-in page.');
