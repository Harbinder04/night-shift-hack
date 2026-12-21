import { ArrowRight, ClipboardList, FileCode2, ListChecks, ShieldCheck, X } from "lucide-react";
import type { Ref } from "react";
import type { CheckDetail, Verification } from "../../src/dashboard/contract";
import { UnifiedDiff } from "./diff";
import { Badge, CopyId, count, duration, elapsed, Empty, label, Loading, RequestError, TimeField } from "./ui";

export function VerificationCard({ record }: { record: Verification }) {
  return <div className="verification">
    <div className="item-title"><h5><CopyId value={record.id} name="Verification ID" /></h5>{record.outcome && <Badge value={record.outcome} />}</div>
    <dl className="key-values compact">
      {record.execution && <div><dt>Execution</dt><dd>{record.execution}</dd></div>}
      {record.repetitions !== null && <div><dt>Reported race repetitions</dt><dd>{count(record.repetitions)}</dd></div>}
      {record.checksNotRun.length > 0 && <div><dt>Checks not run</dt><dd>{record.checksNotRun.map(label).join(", ")}</dd></div>}
    </dl>
    {record.stages.length === 0 ? <Empty>No verification stages recorded.</Empty> : <ul className="stage-list">{record.stages.map((stage, index) => {
      const isRace = stage.stage === "race";
      return <li key={index}>
        <div className="item-title"><span className="stage-name">{label(stage.stage)}</span>{stage.outcome && <Badge value={stage.outcome} />}</div>
        <dl className="key-values compact">
          {stage.durationMs !== null && <div><dt>Duration</dt><dd>{duration(stage.durationMs)}</dd></div>}
          <TimeField name="Started" value={stage.startedAt} /><TimeField name="Ended" value={stage.endedAt} />
          {(isRace || stage.tests.length > 0) && <div><dt>{isRace ? "Observed race test passes" : "Observed test passes"}</dt><dd>
            {stage.tests.length ? <ul className="pass-list">{stage.tests.map((test, testIndex) => <li key={testIndex}><code>{test.name}</code><strong>{count(test.passes)}</strong></li>)}</ul> : "No test pass events saved"}
          </dd></div>}
        </dl>
      </li>;
    })}</ul>}
    <p className="small muted verification-note">Reported repetitions are configured. Observed passes count saved pass events per test, not total executions.</p>
  </div>;
}

function Findings({ data }: { data: CheckDetail }) {
  const hasFindings = Boolean(data.summary || data.failure || data.locations.length || data.signatures.length);
  const explanation = data.state === "clean" ? "This check passed without a reported race." : data.state === "missed" ?
    "The scheduler marked this check as missed, so there is no diagnostic to review." : data.state === "queued" || data.state === "running" ?
    "This check has not saved a diagnostic result yet." : "No investigation findings are saved for this check.";
  return <section className="detail-section" aria-labelledby="findings-heading">
    <h3 id="findings-heading">Findings</h3>
    {!hasFindings && <Empty>{explanation}</Empty>}
    {data.summary && <p className="saved-text">{data.summary}</p>}
    {data.failure && <p className="failure-note saved-text">{label(data.failure)}</p>}
    {(data.locations.length > 0 || data.signatures.length > 0) && <div className="findings-grid">
      {data.locations.length > 0 && <div><h4>Affected source locations</h4><ul className="plain-list">{data.locations.map((location, index) => <li key={index}><code>{location.file}:{location.line}</code>{location.test && <span className="muted small">{location.test}</span>}</li>)}</ul></div>}
      {data.signatures.length > 0 && <div><h4>Race signatures</h4><ul className="plain-list">{data.signatures.map((signature) => <li key={signature.fingerprint}><CopyId value={signature.fingerprint} name="Race signature" />{signature.recurring && <Badge value="recurring" />}</li>)}</ul></div>}
    </div>}
  </section>;
}

function RetryList({ retries }: { retries: CheckDetail["retries"] }) {
  return <ol className="attempt-list">{retries.map((retry, index) => <li key={index}>
    <div className="item-title"><strong>{label(retry.decision)}</strong>{retry.classification && <Badge value={retry.classification} />}</div>
    <dl className="key-values compact">
      {retry.attempt !== null && <div><dt>Attempt</dt><dd>{count(retry.attempt)}</dd></div>}
      <TimeField name="Decision time" value={retry.at} /><TimeField name="Retry scheduled" value={retry.retryAt} />
    </dl>
  </li>)}</ol>;
}

function Attempts({ data }: { data: CheckDetail }) {
  return <section className="detail-section" aria-labelledby="attempts-heading">
    <h3 id="attempts-heading">Attempts &amp; retries</h3>
    {data.attempts.length ? <ol className="attempt-list">{data.attempts.map((attempt, index) => <li key={index}>
      <div className="item-title"><h4>Attempt {attempt.attempt}</h4><Badge value={attempt.status} /></div>
      <dl className="key-values compact">
        {attempt.mode !== "unknown" && <div><dt>Mode</dt><dd>{attempt.mode === "offline" ? "Scripted" : "Live model"}</dd></div>}
        {attempt.model && <div><dt>Model</dt><dd>{attempt.model}</dd></div>}
        {attempt.tokens !== null && <div><dt>Tokens</dt><dd>{count(attempt.tokens)}</dd></div>}
        {attempt.candidateId && <div><dt>Candidate</dt><dd><CopyId value={attempt.candidateId} name="Candidate ID" /></dd></div>}
        <TimeField name="Started" value={attempt.startedAt} /><TimeField name="Ended" value={attempt.endedAt} />
      </dl>
    </li>)}</ol> : null}
    {data.retries.length > 0 && <><h4>Retry decisions</h4><RetryList retries={data.retries} /></>}
  </section>;
}

function DiagnosticComparison({ before, record }: { before: CheckDetail["diagnostic"]; record: Verification }) {
  const race = record.stages.find(({ stage }) => stage === "race");
  return <dl className="diagnostic-comparison">
    <div><dt>Before · baseline diagnostic</dt><dd>{before ? <Badge value={before} /> : "No saved baseline result"}</dd></div>
    <ArrowRight size={15} aria-hidden="true" />
    <div><dt>After · candidate race check</dt><dd>{race?.outcome ? <Badge value={race.outcome} /> :
      record.checksNotRun.includes("race") ? "Race check was not run" : "No saved race check result"}</dd></div>
  </dl>;
}

function Candidates({ data }: { data: CheckDetail }) {
  const associated = new Set(data.candidates.flatMap((candidate) => candidate.verification.map(({ id }) => id)));
  const other = data.verification.filter(({ id }) => !associated.has(id));
  const verified = (candidate: CheckDetail["candidates"][number]) => candidate.verification.some(({ outcome }) => outcome === "VERIFIED");
  const candidates = [...data.candidates].sort((a, b) => Number(verified(b)) - Number(verified(a)));
  return <section className="detail-section" aria-labelledby="candidates-heading">
    <h3 id="candidates-heading"><FileCode2 size={16} aria-hidden="true" /> Repair evidence</h3>
    {candidates.map((candidate) => {
      const retries = candidate.attempt === null ? [] : data.retries.filter(({ attempt }) => attempt === candidate.attempt);
      return <article className={`candidate${verified(candidate) ? " candidate-verified" : ""}`} key={candidate.id}>
        <div className="item-title"><h4>{verified(candidate) ? <><ShieldCheck size={16} aria-hidden="true" /> Verified repair</> : "Repair candidate"}</h4>
          {candidate.attempt !== null && <span className="small muted">Attempt {candidate.attempt}</span>}</div>
        <CopyId value={candidate.id} name="Candidate ID" />
        {verified(candidate) && <p className="small muted">This candidate passed verification. It was not applied to the checkout.</p>}
        {candidate.file && <dl className="key-values compact"><div><dt>File</dt><dd><code>{candidate.file}</code></dd></div></dl>}
        {candidate.rootCause && <><h5>Root cause</h5><p className="saved-text">{candidate.rootCause}</p></>}
        {candidate.strategy && <><h5>Strategy</h5><p className="saved-text">{candidate.strategy}</p></>}
        <h5>Unified diff</h5>{candidate.patch ? <UnifiedDiff patch={candidate.patch} file={candidate.file} /> : <Empty>No patch recorded for this candidate.</Empty>}
        {retries.length > 0 && <><h5>Retry decisions for this attempt</h5><RetryList retries={retries} /></>}
        <h5><ListChecks size={15} aria-hidden="true" /> Candidate verification</h5>
        {candidate.verification.length ? candidate.verification.map((record) => <div className="verification-result" key={record.id}>
          <DiagnosticComparison before={data.diagnostic} record={record} /><VerificationCard record={record} />
        </div>) : <Empty>No verification recorded for this candidate.</Empty>}
      </article>;
    })}
    {other.length > 0 && <>
      <h4>{data.candidates.length ? "Verification not linked to a candidate" : "Verification"}</h4>
      {other.map((record) => <div className="verification-result" key={record.id}>
        <DiagnosticComparison before={data.diagnostic} record={record} /><VerificationCard record={record} />
      </div>)}
    </>}
  </section>;
}

interface DetailProps {
  id: string;
  data: CheckDetail | null;
  error: string | null;
  pending: boolean;
  monitoringOnly: boolean;
  headingRef: Ref<HTMLHeadingElement>;
  close: () => void;
  refresh: () => void;
}

export function CheckDetailPanel({ id, data, error, pending, monitoringOnly, headingRef, close, refresh }: DetailProps) {
  const runtime = data ? elapsed(data.startedAt, data.endedAt) : null;
  return <section className="panel check-detail" id="check-detail" aria-labelledby="check-detail-heading"
    onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
    <div className="panel-heading">
      <div className="section-icon"><ClipboardList size={17} aria-hidden="true" /></div>
      <div><h2 id="check-detail-heading" tabIndex={-1} ref={headingRef}>Check details</h2><CopyId value={id} name="Check ID" /></div>
      <button type="button" className="button close-detail" onClick={close} aria-label="Close check details"><X size={16} aria-hidden="true" /></button>
    </div>
    {error && <RequestError error={error} pending={pending} retry={refresh} stale={data !== null} />}
    {!data && !error && <Loading>Loading check details…</Loading>}
    {data && <div className="detail-body">
      <div className="item-title detail-title"><h3 className="mono">{data.target}</h3><Badge value={data.state === "failed" || !data.diagnostic ? data.state : data.diagnostic} /></div>
      <dl className="key-values detail-summary">
        {data.state === "failed" && data.diagnostic && <div><dt>Baseline diagnostic</dt><dd><Badge value={data.diagnostic} /></dd></div>}
        {data.count > 1 && <div><dt>Grouped checks</dt><dd>{count(data.count)}</dd></div>}
        <TimeField name="Due" value={data.dueAt} /><TimeField name="Started" value={data.startedAt} /><TimeField name="Ended" value={data.endedAt} />
        {runtime !== null && <div><dt>Duration</dt><dd>{duration(runtime)}</dd></div>}
      </dl>
      <Findings data={data} />
      {(data.candidates.length > 0 || data.verification.length > 0) && <Candidates data={data} />}
      {(data.attempts.length > 0 || data.retries.length > 0) && <Attempts data={data} />}
      {!monitoringOnly && data.state === "race" && !data.attempts.length && !data.retries.length && !data.candidates.length && !data.verification.length &&
        <div className="detail-section"><Empty>No repair or verification evidence is saved for this check.</Empty></div>}
    </div>}
  </section>;
}
