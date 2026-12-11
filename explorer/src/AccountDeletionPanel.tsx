import { useEffect, useState, type FormEvent } from "react";
import { getSession } from "./auth/supabaseBrowser";

type Props = { onDelete: () => Promise<void> };

export function AccountDeletionPanel({ onDelete }: Props) {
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
      setError(err instanceof Error ? err.message : "Unable to delete account");
      setBusy(false);
    }
  }

  return (
    <section className="settings__sec settings__sec--danger">
      <h2 className="settings__h2">Delete account</h2>
      <p className="settings__hint">
        This permanently deletes your sign-in account. Workspaces you created must be deleted first.
      </p>
      {email ? (
        <form className="settings__danger-confirm" onSubmit={(event) => void submit(event)}>
          <label className="settings__label" htmlFor="deleteAccountConfirmation">
            Type <strong>{email}</strong> to confirm
          </label>
          <input
            id="deleteAccountConfirmation"
            className="settings__input"
            autoComplete="off"
            value={confirmation}
            onChange={(event) => setConfirmation(event.target.value)}
          />
          <button className="btn btn--sm btn--danger" type="submit" disabled={busy || confirmation !== email}>
            {busy ? "Deleting…" : "Delete my account"}
          </button>
        </form>
      ) : <p className="settings__hint">Sign in to manage this account.</p>}
      {error ? <p className="settings__danger-error" role="alert">{error}</p> : null}
    </section>
  );
}
