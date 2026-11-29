import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { planProjectRemoval } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { useThreadShells } from "../../state/entities";
import { readUnloadedThreadCount } from "../../state/olderSettledShelf";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  clearComposerDraft,
  composerDraftsAtom,
  findNewTaskDraftKeys,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";

export interface ConfirmRemoveProjectMembersOptions {
  readonly members: ReadonlyArray<EnvironmentProject>;
  readonly groupMemberCount: number;
  readonly hasOtherMembers: boolean;
  readonly displayName: string;
  readonly environmentLabelById: ReadonlyMap<EnvironmentId, string>;
  readonly onRemoved?: (targetKind: "project" | "checkout") => void;
}

export function useProjectRemoval() {
  const gt = useGT();
  const [isRemoving, setIsRemoving] = useState(false);
  const removalPending = useRef(false);
  const threads = useThreadShells();
  const deleteProject = useAtomCommand(projectEnvironment.delete, { reportFailure: false });

  const startRemoval = () => {
    if (removalPending.current) return false;
    removalPending.current = true;
    return true;
  };
  const finishRemoval = () => {
    removalPending.current = false;
    setIsRemoving(false);
  };

  const checkRemovalAccess = (
    members: ReadonlyArray<EnvironmentProject>,
    environmentLabelById: ReadonlyMap<EnvironmentId, string>,
  ) => {
    const denied = members.find(
      (member) => !readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
    );
    if (!denied) return true;
    const environmentLabel = environmentLabelById.get(denied.environmentId);
    Dialog.alert(
      gt("Failed to remove project"),
      environmentLabel
        ? gt("This connection cannot change projects in {environment}.", {
            environment: environmentLabel,
          })
        : gt("This connection cannot change projects in this environment."),
    );
    return false;
  };

  const confirmRemoveProjectMembers = (options: ConfirmRemoveProjectMembersOptions) => {
    const {
      members,
      groupMemberCount,
      hasOtherMembers,
      displayName,
      environmentLabelById,
      onRemoved,
    } = options;
    if (!checkRemovalAccess(members, environmentLabelById) || !startRemoval()) return;

    const plan = planProjectRemoval(
      {
        members: members.map((member) => ({
          ...member,
          environmentLabel: environmentLabelById.get(member.environmentId),
        })),
        groupMemberCount,
        hasOtherMembers,
        displayName,
        threads,
        unloadedThreadCount: readUnloadedThreadCount(members, threads),
      },
      m,
    );

    Dialog.confirm({
      title: plan.targetKind === "checkout" ? gt("Remove checkout") : gt("Remove project"),
      message: plan.confirmationMessage,
      confirmText: plan.targetKind === "checkout" ? gt("Remove checkout") : gt("Remove project"),
      destructive: true,
      onCancel: finishRemoval,
      onConfirm: () => {
        void (async () => {
          setIsRemoving(true);
          if (!checkRemovalAccess(members, environmentLabelById)) return;
          for (const member of members) {
            if (!checkRemovalAccess([member], environmentLabelById)) return;
            const result = await deleteProject({
              environmentId: member.environmentId,
              input: { projectId: member.id, force: true },
            });
            if (result._tag === "Failure") {
              if (!isAtomCommandInterrupted(result)) {
                const error = squashAtomCommandFailure(result);
                Dialog.alert(
                  gt('Failed to remove "{project}"', { project: member.title }),
                  error instanceof Error
                    ? (errorDisplayMessage(error, m) ?? error.message)
                    : gt("An error occurred."),
                );
              }
              return;
            }
            await waitForComposerDraftsLoaded()
              .then(() => {
                for (const draftKey of findNewTaskDraftKeys(
                  appAtomRegistry.get(composerDraftsAtom),
                  {
                    environmentId: member.environmentId,
                    projectId: member.id,
                  },
                )) {
                  clearComposerDraft(draftKey);
                }
              })
              .catch((error) => {
                console.warn("[project-removal] could not clear composer drafts", error);
              });
          }
          const targetKind = plan.targetKind === "checkout" ? "checkout" : "project";
          onRemoved?.(targetKind);
        })().finally(finishRemoval);
      },
    });
  };

  return {
    isRemoving,
    confirmRemoveProjectMembers,
  };
}
