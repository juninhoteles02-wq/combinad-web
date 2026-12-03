// Google Agenda falso no formato do googleapis de verdade (métodos no protótipo de uma classe).
// instalarGoogleFalso() troca o módulo "googleapis" no cache do require e devolve o objeto de eventos.
class Events {
  constructor() { this.itens = []; this.seq = 0; this.chamadas = 0; this.falharProximas = 0; this.emVoo = 0; this.picoEmVoo = 0; }
  async _passo() {
    this.chamadas++;
    this.emVoo++; this.picoEmVoo = Math.max(this.picoEmVoo, this.emVoo);
    await new Promise((r) => setTimeout(r, 5));
    this.emVoo--;
    if (this.falharProximas > 0) { this.falharProximas--; throw Object.assign(new Error("Rate Limit Exceeded"), { code: 403, errors: [{ reason: "rateLimitExceeded" }] }); }
  }
  async list(p) {
    await this._passo();
    let r = this.itens.filter((e) => p.showDeleted || e.status !== "cancelled");
    for (const f of p.privateExtendedProperty || []) {
      const [k, v] = f.split("=");
      r = r.filter((e) => ((e.extendedProperties || {}).private || {})[k] === v);
    }
    if (p.timeMin) r = r.filter((e) => e.start.dateTime && new Date(e.start.dateTime) >= new Date(p.timeMin));
    if (p.timeMax) r = r.filter((e) => e.start.dateTime && new Date(e.start.dateTime) <= new Date(p.timeMax));
    return { data: { items: JSON.parse(JSON.stringify(r.slice(0, p.maxResults || 250))) } };
  }
  async get(p) { await this._passo(); const e = this.itens.find((x) => x.id === p.eventId); if (!e) throw Object.assign(new Error("Not Found"), { code: 404 }); return { data: JSON.parse(JSON.stringify(e)) }; }
  async insert(p) {
    await this._passo();
    const b = JSON.parse(JSON.stringify(p.requestBody));
    // o Google devolve dateTime com fuso; o servidor manda sem
    for (const k of ["start", "end"]) if (b[k] && b[k].dateTime && b[k].dateTime.length === 19) b[k].dateTime += "-03:00";
    const e = { id: `ev${++this.seq}`, status: "confirmed", ...b };
    this.itens.push(e);
    return { data: JSON.parse(JSON.stringify(e)) };
  }
  async patch(p) {
    await this._passo();
    const e = this.itens.find((x) => x.id === p.eventId);
    if (!e) throw Object.assign(new Error("Not Found"), { code: 404 });
    const b = JSON.parse(JSON.stringify(p.requestBody));
    for (const k of ["start", "end"]) if (b[k] && b[k].dateTime && b[k].dateTime.length === 19) b[k].dateTime += "-03:00";
    if (b.extendedProperties && b.extendedProperties.private) {
      const atual = (e.extendedProperties && e.extendedProperties.private) || {};
      const novo = { ...atual };
      for (const [k, v] of Object.entries(b.extendedProperties.private)) { if (v === null) delete novo[k]; else novo[k] = v; }
      e.extendedProperties = { private: novo };
      delete b.extendedProperties;
    }
    Object.assign(e, b);
    return { data: JSON.parse(JSON.stringify(e)) };
  }
  async delete(p) { await this._passo(); this.itens = this.itens.filter((x) => x.id !== p.eventId); return { data: "" }; }
}
function instalarGoogleFalso() {
  const events = new Events();
  const fake = { google: { auth: { GoogleAuth: class { async getClient() { return {}; } } }, calendar: () => ({ events, calendars: {} }) } };
  require.cache[require.resolve("googleapis")] = { id: "googleapis", filename: "googleapis", loaded: true, exports: fake };
  return events;
}
module.exports = { Events, instalarGoogleFalso };
