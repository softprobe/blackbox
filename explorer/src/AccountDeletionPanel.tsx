import { useEffect, useState, type FormEvent } from "react";
import { getSession } from "./auth/supabaseBrowser";
import { useT } from "./i18n";

type Props = { onDelete: () => Promise<void> };

export function AccountDeletionPanel({ onDelete }: Props) {
  const t = useT();
  const [email, setEmail] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    void getSession().then((session) => {
      if (current) setEmail(session?.user.email || "");
    });
    return () => { current = false; };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setBusy(true);
    try {
      await onDelete();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("set.acctDel.error"));
      setBusy(false);
    }
  }

  return (
    <section className="settings__sec settings__sec--danger">
      <h2 className="settings__h2">{t("set.acctDel.title")}</h2>
      <p className="settings__hint">{t("set.acctDel.hint")}</p>
      {email ? (
        <form className="settings__danger-confirm" onSubmit={(event) => void submit(event)}>
          <label className="settings__label" htmlFor="deleteAccountConfirmation">
            {t("set.wsDel.confirmBefore")}<strong>{email}</strong>{t("set.wsDel.confirmAfter")}
          </label>
          <input
            id="deleteAccountConfirmation"
            className="settings__input"
            autoComplete="off"
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
          />
          <button className="btn btn--sm btn--danger" type="submit" disabled={busy || confirmation !== email}>
            {busy ? t("ui.deleting") : t("set.acctDel.submit")}
          </button>
        </form>
      ) : <p className="settings__hint">{t("set.acctDel.signIn")}</p>}
      {error ? <p className="settings__danger-error" role="alert">{error}</p> : null}
    </section>
  );
}
