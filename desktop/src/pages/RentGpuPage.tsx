import { useCallback, useEffect, useState } from "react";
import type { OfferFilters, VastAccount, VastInstance, VastOffer } from "../api";
import {
  forgetHostKey,
  vastAccount,
  vastInstanceAction,
  vastInstances,
  vastLinkKey,
  vastRent,
  vastSearchOffers,
  vastUnlinkKey,
} from "../api";

type Props = {
  /** Fill the Server page with a rented machine's SSH details and open it. */
  onUseInstance: (target: { host: string; port: number; username: string; keyPath: string }) => void;
};

type Status = { tone: "neutral" | "good" | "bad"; message: string };

// Vast runs VMs on consumer cards only, so the list leads with those.
const GPU_CHOICES = ["", "RTX 3090", "RTX 4090", "RTX 5090", "RTX 4080", "RTX 3090 Ti", "RTX A5000", "RTX A6000"];

const money = (value: number | null | undefined) => (value == null ? "—" : `$${value.toFixed(value < 1 ? 3 : 2)}`);

export function RentGpuPage({ onUseInstance }: Props) {
  const [account, setAccount] = useState<VastAccount | null>(null);
  const [keyInput, setKeyInput] = useState("");
  const [filters, setFilters] = useState<OfferFilters>({ gpuName: "RTX 4090", minGpuRamGb: 16, maxPricePerHour: 1, minDiskGb: 80 });
  const [offers, setOffers] = useState<VastOffer[]>([]);
  const [instances, setInstances] = useState<VastInstance[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>({ tone: "neutral", message: "Link a Vast.ai API key to rent a GPU from here." });

  const loadInstances = useCallback(async () => {
    try {
      setInstances(await vastInstances());
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    }
  }, []);

  useEffect(() => {
    vastAccount()
      .then((result) => {
        setAccount(result);
        if (result.linked) void loadInstances();
      })
      .catch((error) => setStatus({ tone: "bad", message: String(error) }));
  }, [loadInstances]);

  // A new rental takes minutes to boot; keep its status fresh until it settles.
  const settling = instances.some((instance) => instance.ours && instance.status !== "running" && instance.status !== "stopped" && instance.status !== "exited");
  useEffect(() => {
    if (!account?.linked || !settling) return;
    const timer = window.setInterval(loadInstances, 15000);
    return () => window.clearInterval(timer);
  }, [account, settling, loadInstances]);

  const act = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    try {
      await work();
    } catch (error) {
      setStatus({ tone: "bad", message: String(error) });
    } finally {
      setBusy(null);
    }
  };

  const link = () =>
    act("link", async () => {
      const result = await vastLinkKey(keyInput);
      setKeyInput("");
      setAccount(result);
      setStatus({ tone: "good", message: "Vast.ai key linked and stored in Windows Credential Manager." });
      await loadInstances();
    });

  const unlink = () =>
    act("unlink", async () => {
      if (!window.confirm("Remove the Vast.ai API key from this computer? Running instances keep running and billing.")) return;
      await vastUnlinkKey();
      setAccount({ linked: false, credit: null, balance: null });
      setOffers([]);
      setInstances([]);
      setStatus({ tone: "neutral", message: "Key removed." });
    });

  const search = () =>
    act("search", async () => {
      const result = await vastSearchOffers(filters);
      setOffers(result);
      setStatus({
        tone: result.length ? "good" : "neutral",
        message: result.length
          ? `${result.length} offers that can run the worker, cheapest first.`
          : "No matching offers. Raise the price limit or pick another GPU.",
      });
    });

  const rent = (offer: VastOffer) =>
    act(`rent-${offer.id}`, async () => {
      const disk = Math.max(80, filters.minDiskGb ?? 80);
      const confirmed = window.confirm(
        `Rent ${offer.gpuName} (${offer.gpuRamGb.toFixed(0)} GB) for about ${money(offer.pricePerHour)} per hour, with ${disk} GB of disk?\n\n` +
          "Billing starts now and continues until you stop or destroy the instance. Vast VMs can take 10 to 30 minutes to boot.",
      );
      if (!confirmed) return;
      const rental = await vastRent(offer.id, disk);
      setStatus({
        tone: "good",
        message: `Instance ${rental.instanceId} is starting. When it shows Running, press Use to install the worker on it.`,
      });
      await loadInstances();
    });

  const instanceAction = (instance: VastInstance, action: "start" | "stop" | "destroy") =>
    act(`${action}-${instance.id}`, async () => {
      if (action === "destroy") {
        const confirmed = window.confirm(
          `Destroy instance ${instance.id}? This deletes the machine and everything on it, including voices that are not backed up. It cannot be undone.`,
        );
        if (!confirmed) return;
      }
      await vastInstanceAction(instance.id, action);
      setStatus({
        tone: "good",
        message:
          action === "stop"
            ? `Instance ${instance.id} is stopping. GPU billing ends; disk storage is still billed.`
            : action === "start"
              ? `Instance ${instance.id} is starting. A stopped machine can lose its GPU to another renter; if it stays queued, rent a new one.`
              : `Instance ${instance.id} destroyed.`,
      });
      await loadInstances();
    });

  const use = (instance: VastInstance) =>
    act(`use-${instance.id}`, async () => {
      if (!instance.sshHost || !instance.sshPort) return;
      // A recycled address carries an old host key; forget it so ssh trusts the new machine.
      await forgetHostKey(instance.sshHost, instance.sshPort);
      onUseInstance({
        host: instance.sshHost,
        port: instance.sshPort,
        username: "root",
        keyPath: instance.keyPath ?? "",
      });
    });

  const number = (value: string) => (value === "" ? undefined : Number(value));

  return (
    <div className="page">
      <div className="eyebrow">CLOUD GPU</div>
      <h1>Rent a GPU</h1>
      <p className="lede">
        Rent a Vast.ai machine without leaving the app. The app rents a VM, which can run the worker's Docker engines,
        and hands it to the Server page for installation.
      </p>

      <section className="panel">
        <div className="panel-head">
          <span className="step">01</span>
          <div>
            <h2>Vast.ai account</h2>
            <p>Create a key at cloud.vast.ai under Account, Keys. It is stored in Windows Credential Manager, never in the app's files.</p>
          </div>
          {account?.linked && <span className="pill good">Linked</span>}
        </div>
        {account?.linked ? (
          <>
            <div className="stat-grid">
              <div className="stat">
                <span className="stat-label">Credit</span>
                <span className="stat-value">{money(account.credit)}</span>
                <span className="stat-note">available to spend</span>
              </div>
            </div>
            <div className="actions">
              <button className="secondary" disabled={busy !== null} onClick={unlink}>
                Remove key
              </button>
            </div>
          </>
        ) : (
          <>
            <label>
              API key
              <input type="password" value={keyInput} onChange={(event) => setKeyInput(event.target.value)} spellCheck={false} autoComplete="off" />
            </label>
            <div className="actions">
              <button className="primary" disabled={busy !== null || keyInput.trim().length < 20} onClick={link}>
                {busy === "link" ? "Checking…" : "Link key"}
              </button>
            </div>
          </>
        )}
      </section>

      {account?.linked && (
        <section className="panel">
          <div className="panel-head">
            <span className="step">02</span>
            <div>
              <h2>Find a machine</h2>
              <p>Only verified, VM-capable single-GPU hosts with CUDA 12.1 or newer are listed.</p>
            </div>
          </div>
          <div className="grid two">
            <label>
              GPU
              <select value={filters.gpuName ?? ""} onChange={(event) => setFilters({ ...filters, gpuName: event.target.value || undefined })}>
                {GPU_CHOICES.map((name) => (
                  <option key={name} value={name}>
                    {name || "Any GPU"}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Minimum VRAM (GB)
              <input type="number" min={8} value={filters.minGpuRamGb ?? ""} onChange={(event) => setFilters({ ...filters, minGpuRamGb: number(event.target.value) })} />
            </label>
            <label>
              Maximum price ($ per hour)
              <input type="number" min={0} step={0.05} value={filters.maxPricePerHour ?? ""} onChange={(event) => setFilters({ ...filters, maxPricePerHour: number(event.target.value) })} />
            </label>
            <label>
              Disk (GB, 80 minimum)
              <input type="number" min={80} value={filters.minDiskGb ?? ""} onChange={(event) => setFilters({ ...filters, minDiskGb: number(event.target.value) })} />
            </label>
          </div>
          <div className="actions">
            <button className="primary" disabled={busy !== null} onClick={search}>
              {busy === "search" ? "Searching…" : "Search offers"}
            </button>
          </div>
          {offers.length > 0 && (
            <table className="table">
              <thead>
                <tr>
                  <th>GPU</th>
                  <th>VRAM</th>
                  <th>Per hour</th>
                  <th>Reliability</th>
                  <th>Download</th>
                  <th>Location</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {offers.map((offer) => (
                  <tr key={offer.id}>
                    <td>
                      <strong>{offer.gpuName}</strong>
                    </td>
                    <td>{offer.gpuRamGb.toFixed(0)} GB</td>
                    <td>{money(offer.pricePerHour)}</td>
                    <td>{offer.reliability == null ? "—" : `${(offer.reliability * 100).toFixed(1)}%`}</td>
                    <td>{offer.downloadMbps == null ? "—" : `${Math.round(offer.downloadMbps)} Mbps`}</td>
                    <td>{offer.location ?? "—"}</td>
                    <td className="row-actions">
                      <button className="link" disabled={busy !== null} onClick={() => rent(offer)}>
                        {busy === `rent-${offer.id}` ? "Renting…" : "Rent"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      {account?.linked && (
        <section className="panel">
          <div className="panel-head">
            <span className="step">03</span>
            <div>
              <h2>Your instances</h2>
              <p>Stop a machine when you are done to end GPU billing. Back up your voices before destroying one.</p>
            </div>
            <button className="secondary" disabled={busy !== null} onClick={() => void loadInstances()}>
              Refresh
            </button>
          </div>
          {instances.length === 0 ? (
            <div className="empty">No instances on this account.</div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Instance</th>
                  <th>GPU</th>
                  <th>Status</th>
                  <th>Per hour</th>
                  <th>SSH</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {instances.map((instance) => (
                  <tr key={instance.id}>
                    <td>
                      <strong>{instance.id}</strong>
                      {instance.ours ? <span className="muted"> · this app</span> : instance.label && <span className="muted"> · {instance.label}</span>}
                    </td>
                    <td>{instance.gpuName ?? "—"}</td>
                    <td title={instance.statusMessage ?? undefined}>{instance.status}</td>
                    <td>{money(instance.pricePerHour)}</td>
                    <td>{instance.sshHost && instance.sshPort ? `${instance.sshHost}:${instance.sshPort}` : "—"}</td>
                    <td className="row-actions">
                      {instance.status === "running" && instance.sshHost && (
                        <button className="link" disabled={busy !== null} onClick={() => use(instance)} title={instance.keyPath ? undefined : "Rented outside this app: enter your own key path on the Server page"}>
                          Use
                        </button>
                      )}
                      {instance.status === "running" ? (
                        <button className="link" disabled={busy !== null} onClick={() => instanceAction(instance, "stop")}>
                          Stop
                        </button>
                      ) : (
                        <button className="link" disabled={busy !== null} onClick={() => instanceAction(instance, "start")}>
                          Start
                        </button>
                      )}
                      <button className="link danger" disabled={busy !== null} onClick={() => instanceAction(instance, "destroy")}>
                        Destroy
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}

      <div className={`result ${status.tone}`}>
        <span className="result-indicator" />
        <span>{status.message}</span>
      </div>
    </div>
  );
}
