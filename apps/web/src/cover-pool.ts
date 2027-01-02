type Host = (state: "offscreen" | "loading") => void;

// A slot belongs to a mounted card, not a URL: moving an iframe reloads its document.
export class CoverPool {
  private residents = new Set<Host>();
  private visible = new Set<Host>();

  constructor(private limit = 12) {}

  has(host: Host) {
    return this.residents.has(host);
  }

  show(host: Host) {
    this.visible.add(host);
    this.fill();
  }

  hide(host: Host) {
    if (!this.visible.delete(host)) return;
    if (this.residents.delete(host)) this.residents.add(host);
    this.fill();
  }

  release(host: Host) {
    this.visible.delete(host);
    if (this.residents.delete(host)) this.fill();
  }

  private fill() {
    for (const host of this.visible) {
      if (this.residents.has(host)) continue;
      if (this.residents.size >= this.limit) {
        const oldest = [...this.residents].find((other) => !this.visible.has(other));
        if (!oldest) return;
        this.residents.delete(oldest);
        oldest("offscreen");
      }
      this.residents.add(host);
      host("loading");
    }
  }
}
