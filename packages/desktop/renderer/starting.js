const detail = document.querySelector('#detail');
const progress = document.querySelector('#progress');
const bar = document.querySelector('#bar');
const hint = document.querySelector('#hint');
const actions = document.querySelector('#actions');
const logs = document.querySelector('#logs');
const openedAt = Date.now();

function render(status) {
  const elapsed = Math.max(status?.elapsedMs ?? 0, Date.now() - openedAt);
  if (status?.detail) {
    const count = status.total ? ` · ${Math.min(status.step, status.total)} of ${status.total}` : '';
    detail.textContent = `${status.detail}${count}`;
  }
  if (status?.total) {
    progress.classList.add('determinate');
    bar.style.width = `${Math.round((Math.min(status.step, status.total) / status.total) * 100)}%`;
  }
  // Explain a long first launch before anyone wonders whether Gian is stuck.
  if (elapsed > 6_000 || status?.step > 0) hint.hidden = false;
  if (elapsed > 45_000) actions.hidden = false;
}

window.gianDesktop?.startup?.onStatus(render);
setInterval(() => render(null), 1_000);

logs.addEventListener('click', () => {
  void window.gianDesktop?.openLogs();
});
