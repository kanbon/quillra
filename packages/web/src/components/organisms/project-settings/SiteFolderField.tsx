/**
 * "Site folder" setting inside the site details form. Shows which folder
 * of the repository Quillra starts the dev server in and lets an admin
 * pin one of the folders that look like a website. The parent form owns
 * the chosen value and saves it together with the other fields.
 */

import { Spinner } from "@/components/atoms/Spinner";
import { useT } from "@/i18n/i18n";
import { selectLikeInputClassName } from "@/lib/github";
import type { PreviewSetup } from "./types";

const AUTO_VALUE = "auto";
const DIR_PREFIX = "dir:";

type Props = {
  /** Result of GET /preview/setup, undefined while loading or after an error. */
  setup: PreviewSetup | undefined;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  /** The pinned folder chosen in the form, null for automatic detection. */
  value: string | null;
  onChange: (value: string | null) => void;
  disabled: boolean;
};

export function SiteFolderField({
  setup,
  loading,
  failed,
  onRetry,
  value,
  onChange,
  disabled,
}: Props) {
  const { t } = useT();

  // The API cannot pin the repository root (an empty folder clears the pin),
  // so the root is left out of the choices and reached through "automatic".
  const candidates = (setup?.candidates ?? []).filter((candidate) => candidate.dir !== "");
  const valueIsListed = value === null || candidates.some((candidate) => candidate.dir === value);
  // A known list without the pinned folder means the folder is gone. While
  // the list is still unknown the pinned folder is shown without a remark.
  const pinnedLabel =
    value !== null && setup
      ? t("projectSettings.siteFolder.optionMissing", { folder: value })
      : value;

  const folderLabel = (dir: string) => (dir === "" ? t("projectSettings.siteFolder.root") : dir);

  return (
    <div className="rounded-xl border border-neutral-200 bg-neutral-50/50 p-4">
      <label
        htmlFor="project-site-folder"
        className="mb-2 block text-[12px] font-semibold uppercase tracking-wider text-neutral-500"
      >
        {t("projectSettings.siteFolder.label")}
      </label>
      <select
        id="project-site-folder"
        className={selectLikeInputClassName()}
        value={value === null ? AUTO_VALUE : `${DIR_PREFIX}${value}`}
        disabled={disabled}
        aria-describedby="project-site-folder-help"
        onChange={(event) => {
          const next = event.target.value;
          onChange(next.startsWith(DIR_PREFIX) ? next.slice(DIR_PREFIX.length) : null);
        }}
      >
        <option value={AUTO_VALUE}>{t("projectSettings.siteFolder.auto")}</option>
        {candidates.map((candidate) => {
          const details = [candidate.framework, candidate.packageName].filter(Boolean).join(", ");
          return (
            <option key={candidate.dir} value={`${DIR_PREFIX}${candidate.dir}`}>
              {details ? `${candidate.dir} (${details})` : candidate.dir}
            </option>
          );
        })}
        {!valueIsListed && value !== null && (
          <option value={`${DIR_PREFIX}${value}`}>{pinnedLabel}</option>
        )}
      </select>
      <p id="project-site-folder-help" className="mt-1.5 text-[11px] text-neutral-500">
        {t("projectSettings.siteFolder.help")}
      </p>

      {loading && (
        <p className="mt-3 flex items-center gap-2 text-xs text-neutral-500" role="status">
          <Spinner className="size-3" />
          {t("projectSettings.siteFolder.loading")}
        </p>
      )}

      {failed && !loading && (
        <p className="mt-3 text-xs text-red-600" role="alert">
          {t("projectSettings.siteFolder.loadError")}{" "}
          <button
            type="button"
            onClick={onRetry}
            className="font-medium underline underline-offset-2 hover:text-red-700"
          >
            {t("common.retry")}
          </button>
        </p>
      )}

      {setup && !loading && !setup.inspected && (
        <p className="mt-2 text-xs text-neutral-500">
          {t("projectSettings.siteFolder.notInspected")}
        </p>
      )}

      {setup && !loading && setup.inspected && (
        <div className="mt-3 rounded-md border border-neutral-200 bg-white px-3 py-2 text-xs text-neutral-700">
          <p>
            {t("projectSettings.siteFolder.current", { folder: folderLabel(setup.appDir) })}{" "}
            <span className="text-neutral-500">
              {setup.appDirSource === "pinned" && t("projectSettings.siteFolder.sourcePinned")}
              {setup.appDirSource === "detected" && t("projectSettings.siteFolder.sourceDetected")}
              {setup.appDirSource === "root" && t("projectSettings.siteFolder.sourceRoot")}
            </span>
          </p>
          {setup.commandLabel && (
            <p className="mt-0.5 text-neutral-500">
              {t("projectSettings.siteFolder.command", { command: setup.commandLabel })}
            </p>
          )}
        </div>
      )}

      {setup && !loading && setup.ambiguous && !setup.pinnedAppDir && (
        <p className="mt-2 text-xs text-amber-600">{t("projectSettings.siteFolder.ambiguous")}</p>
      )}
    </div>
  );
}
