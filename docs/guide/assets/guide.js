// Digital Wallet guide: a Copy button on every code block, and the current page marked in the nav.
// Plain browser script: no modules, no dependencies.

document.querySelectorAll('pre > code').forEach((code) => {
  const pre = code.parentElement;
  if (pre.classList.contains('output') || pre.classList.contains('diagram')) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy-btn';
  button.textContent = 'Copy';
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code.innerText);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Select and copy';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1500);
  });
  pre.appendChild(button);
});

const here = location.pathname.split('/').pop() || 'index.html';
document.querySelectorAll('header.site nav a').forEach((link) => {
  if (link.getAttribute('href') === here) link.setAttribute('aria-current', 'page');
});
