const printingPhases = new Set(['printing', 'paused', 'stopping']);
const intakePhases = new Set(['idle', 'disconnected', 'connecting', 'completed', 'failed']);

function errorMessage(error) {
  return String(error?.message ?? error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
}

export class BuddyControls {
  constructor(api, { job, onSent, onChange }) {
    this.api = api;
    this.job = job;
    this.onSent = onSent;
    this.onChange = onChange;
    this.paired = false;
    this.online = false;
    this.status = null;
    this.message = '';
    this.working = '';
    this.timer = null;
    this.revision = 0;
    this.element = (id) => document.getElementById(`buddy-${id}`);

    this.element('pair-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const field = this.element('code');
      const code = field.value.trim();
      if (!code) return;
      this.perform('Pairing with the phone…', async () => {
        const status = await api.pair(code);
        this.revision++;
        this.paired = true;
        this.receive(status);
        field.value = '';
      });
    });
    this.element('send').addEventListener('click', () => {
      const job = this.job();
      if (!job || !this.online || !intakePhases.has(this.status.phase)) return;
      this.perform('Sending G-code to the phone…', async () => {
        await api.upload(job.gcode, job.name);
        this.onSent(job);
        await this.refresh();
      });
    });
    this.element('start').addEventListener('click', () => {
      if (!this.canStart) return;
      this.perform('Starting the print on the phone…', async () => {
        await api.start();
        await this.refresh();
      });
    });
    this.element('stop').addEventListener('click', () => {
      if (!this.online || !this.printing) return;
      this.perform('Sending emergency stop…', async () => {
        await api.stop();
        await this.refresh();
      });
    });
    this.element('forget').addEventListener('click', () => {
      this.perform('Forgetting the phone…', async () => {
        await api.forget();
        this.revision++;
        this.paired = false;
        this.online = false;
        this.status = null;
        clearTimeout(this.timer);
      });
    });
  }

  get printing() { return printingPhases.has(this.status?.phase); }
  get canStart() {
    return this.online && this.status.usbConnected && this.status.phase === 'queued' && this.status.remoteStartAllowed;
  }

  async perform(message, action) {
    if (!this.api || this.working) return;
    this.working = message;
    this.message = '';
    clearTimeout(this.timer);
    this.notify();
    try {
      await action();
    } catch (error) {
      this.message = errorMessage(error);
    } finally {
      this.working = '';
      this.notify();
      this.schedule();
    }
  }

  async refresh() {
    if (!this.paired) return;
    const revision = this.revision;
    try {
      const status = await this.api.status();
      if (revision === this.revision) this.receive(status);
    } catch {
      if (revision === this.revision) this.online = false;
    }
    this.notify();
  }

  receive(status) {
    this.status = status;
    this.online = true;
  }

  schedule() {
    clearTimeout(this.timer);
    if (!this.paired || this.working) return;
    this.timer = setTimeout(async () => {
      await this.refresh();
      this.schedule();
    }, this.printing ? 1200 : 3000);
  }

  notify() {
    this.render();
    this.onChange();
  }

  describe() {
    if (!this.api) return 'Use the Windows app to pair with Android.';
    if (this.working || this.message) return this.working || this.message;
    if (!this.paired) return '';
    if (!this.online) return 'The phone is offline. Check the print status on the phone before retrying.';
    const { phase, usbConnected, jobName, message } = this.status;
    if (phase === 'queued') {
      if (!usbConnected) return `${jobName} is on the phone. Connect the MINI+ to the phone by USB to print.`;
      return this.canStart
        ? `${jobName} is ready. Check that the MINI+ is idle and its plate is clear before starting.`
        : `${jobName} is ready. Open Layer Depot Buddy on the phone to start printing.`;
    }
    if (message) return message;
    return usbConnected ? 'Android paired. MINI+ connected by USB.' : 'Android paired. The phone is waiting for the MINI+ USB connection.';
  }

  render() {
    const { api, paired, online, status, working } = this;
    const draft = this.job();
    const jobQueued = online && status.phase === 'queued';
    const showProgress = online && (this.printing || status.phase === 'completed') && status.total > 0;
    this.element('pair-form').hidden = paired;
    this.element('pair').disabled = !api || Boolean(working);
    this.element('status').textContent = this.describe();
    this.element('send').hidden = !draft || !online || !intakePhases.has(status.phase);
    this.element('send').disabled = Boolean(working);
    this.element('start').hidden = !jobQueued || !this.canStart;
    this.element('start').disabled = Boolean(working);
    this.element('stop').hidden = !online || !this.printing;
    this.element('stop').disabled = Boolean(working) || status?.phase === 'stopping';
    this.element('forget').hidden = !paired;
    this.element('forget').disabled = Boolean(working);
    this.element('progress').hidden = !showProgress;
    if (showProgress) {
      this.element('progress-meter').value = Math.min(100, 100 * status.sent / status.total);
      this.element('progress-text').textContent = `${status.sent.toLocaleString()} of ${status.total.toLocaleString()} commands acknowledged`;
    }
  }
}
