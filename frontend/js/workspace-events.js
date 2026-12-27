export function revisionPoll({ read, changed, unavailable, visible = () => !document.hidden, interval = 250, initialRevision = null }) {
  let revision = initialRevision;
  let reading = false;
  let disposed = false;
  let failed = false;
  let pending = null;
  let applying = null;
  let timer = null;
  const lifetime = new AbortController();

  function failure(error) {
    if (!disposed) { failed = true; unavailable(error); }
  }

  async function applyPending() {
    while (!disposed && pending) {
      const latest = pending;
      pending = null;
      if (!failed && revision === latest.revision) continue;
      try {
        await changed(latest);
        if (!disposed) { revision = latest.revision; failed = false; }
      } catch (error) { failure(error); }
    }
  }

  function queue(value) {
    if (!applying && !failed && revision === value.revision) return undefined;
    pending = value;
    if (!applying) applying = applyPending().finally(finishedApplying);
    return applying;
  }

  function finishedApplying() {
    applying = null;
    if (!disposed && pending) {
      const value = pending;
      pending = null;
      queue(value);
    }
  }

  async function check() {
    if (disposed || reading || !visible()) return;
    reading = true;
    let value;
    try {
      value = await read(lifetime.signal);
    } catch (error) { failure(error); }
    finally { reading = false; }
    if (!disposed && value) await queue(value);
  }
  function pause() {
    clearInterval(timer);
    timer = null;
  }

  function visibilityChanged() {
    if (disposed || !visible()) { pause(); return; }
    if (interval !== null) timer ??= setInterval(check, interval);
    void check();
  }

  if (interval !== null && visible()) timer = setInterval(check, interval);
  return { check, visibilityChanged, failure, close: () => { disposed = true; pending = null; pause(); lifetime.abort(); } };
}
