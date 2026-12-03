import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import * as Api from "./api";
import {
	acceptDecisionCounts,
	applyDecisionCounts,
	applyDecisionSnapshot,
	beginDocumentLoad,
	completeDocumentPage,
	failDocumentLoad,
	newestDocument,
	onlyDocumentTimeChanged,
	projectDocuments,
	removeLoadedDocument,
	replaceLoadedDocument,
	replaceProjectTotal,
	settleHttpTotal,
	snapshotDecisionCounts,
	staleDecisionCounts,
	updateDocumentMetadata,
	updateLoadedDocument,
} from "./document-actions";

import type {
	DecisionCounts,
	DecisionSnapshot,
	DocumentMetadata,
	LiveTotal,
	LoadedDocuments,
	ProjectDocuments,
} from "./document-actions";

type CatalogueLoad = {
	controller: AbortController;
	queued?: Api.NavigationProject;
};

/**
 * Load and keep each project's documents and decision counts. `onTotalConflict` is
 * called when a repository total can no longer be ordered against a live one, so the
 * caller can ask the sidebar socket for a fresh snapshot.
 */
export function useProjectDocuments(
	navigation?: Api.Navigation,
	includeArchived = false,
	onTotalConflict?: (repositoryId: string) => void,
) {
	let [catalogue, setCatalogue] = useState<{
		includeArchived: boolean;
		documents: LoadedDocuments;
	}>(() => ({ includeArchived, documents: {} }));
	let includeArchivedRef = useRef(includeArchived);
	includeArchivedRef.current = includeArchived;
	let documents = catalogue.includeArchived === includeArchived ? catalogue.documents : {};
	let loads = useRef(new Map<string, CatalogueLoad>());
	let latestDocuments = useRef(new Map<string, Api.Channel>());
	let liveCounts = useRef(new Map<string, DecisionCounts>());
	let liveTotals = useRef(new Map<string, LiveTotal>());
	let totalConflict = useRef(onTotalConflict);
	totalConflict.current = onTotalConflict;

	let load = useCallback(async (
		project: Api.NavigationProject,
		cursor?: string,
		queue = false,
	) => {
		let id = project.repositoryId;
		let key = `${includeArchived ? "all" : "active"}:${id}`;
		let active = loads.current.get(key);
		if (active) {
			if (queue && cursor === undefined) active.queued = project;
			return;
		}
		let controller = new AbortController();
		let currentLoad: CatalogueLoad = { controller };
		let knownDocuments = cursor === undefined
			? new Set(latestDocuments.current.keys())
			: undefined;
		let liveUpdatesAtRequest = liveTotals.current.get(id)?.updates;
		loads.current.set(key, currentLoad);
		setCatalogue(current => {
			let catalogueDocuments = current.includeArchived === includeArchived
				? current.documents
				: {};
			return {
				includeArchived,
				documents: {
					...catalogueDocuments,
					[id]: beginDocumentLoad(catalogueDocuments[id]),
				},
			};
		});
		try {
			let page = await Api.channels(
				project.repositoryOwner,
				project.repositoryName,
				{ cursor, includeArchived, signal: controller.signal },
			);
			if (loads.current.get(key) !== currentLoad) return;
			let settled = settleHttpTotal(
				liveTotals.current.get(id),
				liveUpdatesAtRequest,
				page.unansweredDecisions,
			);
			let unansweredDecisions = settled.total;
			if (settled.conflict) totalConflict.current?.(id);
			let channels = page.channels.map(channel => {
				let latest = latestDocuments.current.get(channel.id);
				let accepted = acceptDecisionCounts(
					latest ? newestDocument(latest, channel) : channel,
					liveCounts.current.get(channel.id),
				);
				latestDocuments.current.set(channel.id, accepted);
				return accepted;
			}).filter(channel =>
				includeArchived || channel.parentChannelId !== undefined || !channel.archivedAt
			);
			setCatalogue(current => {
				if (current.includeArchived !== includeArchived) return current;
				let loaded = current.documents[id] ?? beginDocumentLoad();
				let preserveMissing = knownDocuments
					? new Set(
						loaded.channels.filter(channel => !knownDocuments.has(channel.id))
							.map(channel => channel.id),
					)
					: undefined;
				return {
					...current,
					documents: {
						...current.documents,
						[id]: completeDocumentPage(
							loaded,
							channels,
							page.nextCursor,
							cursor === undefined,
							preserveMissing,
							unansweredDecisions,
						),
					},
				};
			});
		} catch (error) {
			if (controller.signal.aborted || loads.current.get(key) !== currentLoad) return;
			setCatalogue(current =>
				current.includeArchived !== includeArchived
					? current
					: {
						...current,
						documents: {
							...current.documents,
							[id]: failDocumentLoad(
								current.documents[id] ?? beginDocumentLoad(),
								error,
							),
						},
					}
			);
		} finally {
			if (loads.current.get(key) === currentLoad) {
				loads.current.delete(key);
				if (currentLoad.queued) void load(currentLoad.queued);
			}
		}
	}, [includeArchived]);

	useEffect(() => {
		let prefix = includeArchived ? "all:" : "active:";
		for (let [key, active] of loads.current) {
			if (key.startsWith(prefix)) continue;
			active.queued = undefined;
			active.controller.abort();
			loads.current.delete(key);
		}
		setCatalogue(current =>
			current.includeArchived === includeArchived
				? current
				: { includeArchived, documents: {} }
		);
	}, [includeArchived]);

	useEffect(() => {
		if (!navigation) return;
		let available = new Set(
			navigation.projects.filter(project => project.available)
				.map(project => project.repositoryId),
		);
		for (let [key, active] of loads.current) {
			let id = key.slice(key.indexOf(":") + 1);
			if (!available.has(id)) {
				active.queued = undefined;
				active.controller.abort();
				loads.current.delete(key);
			}
		}
		setCatalogue(current => {
			if (current.includeArchived !== includeArchived) return current;
			let entries = Object.entries(current.documents).filter(([id]) => available.has(id));
			return entries.length === Object.keys(current.documents).length
				? current
				: { ...current, documents: Object.fromEntries(entries) };
		});
		for (let project of navigation.projects) {
			let state = documents[project.repositoryId];
			let key = `${includeArchived ? "all" : "active"}:${project.repositoryId}`;
			if (
				project.available
				&& (!state || (state.status === "loading" && !loads.current.has(key)))
			) void load(project);
		}
	}, [documents, includeArchived, load, navigation]);

	useEffect(() => () => {
		for (let active of loads.current.values()) {
			active.queued = undefined;
			active.controller.abort();
		}
		loads.current.clear();
	}, []);

	let projects = useMemo(
		() => navigation ? projectDocuments(navigation, documents) : [],
		[navigation, documents],
	);
	let loadMore = useCallback((entry: ProjectDocuments) => {
		if (entry.documents.status !== "ready" || !entry.documents.nextCursor) return;
		void load(entry.project, entry.documents.nextCursor);
	}, [load]);
	let refreshProject = useCallback((project: Api.NavigationProject) => {
		void load(project, undefined, true);
	}, [load]);
	let upsertDocument = useCallback((channel: Api.Channel) => {
		let latest = latestDocuments.current.get(channel.id);
		let accepted = acceptDecisionCounts(
			latest ? newestDocument(latest, channel) : channel,
			liveCounts.current.get(channel.id),
		);
		latestDocuments.current.set(channel.id, accepted);
		setCatalogue(current => {
			let visible = current.includeArchived === includeArchivedRef.current;
			if (!visible) return current;
			let existing = Object.values(current.documents).flatMap(state => state.channels)
				.find(value => value.id === channel.id);
			accepted = existing ? newestDocument(existing, accepted) : accepted;
			latestDocuments.current.set(channel.id, accepted);
			// A save moves only the time, which the list does not show: the newest is kept above.
			if (existing && onlyDocumentTimeChanged(existing, accepted)) return current;
			let documents = accepted.archivedAt && !accepted.parentChannelId
					&& !includeArchivedRef.current
				? removeLoadedDocument(current.documents, accepted.id)
				: replaceLoadedDocument(current.documents, accepted);
			return documents === current.documents ? current : { ...current, documents };
		});
	}, []);
	let updateDocument = useCallback((
		documentId: string,
		update: DocumentMetadata,
	) => {
		let latest = latestDocuments.current.get(documentId);
		if (latest) latestDocuments.current.set(documentId, updateDocumentMetadata(latest, update));
		setCatalogue(current => {
			if (current.includeArchived !== includeArchivedRef.current) return current;
			let existing = Object.values(current.documents).flatMap(state => state.channels)
				.find(value => value.id === documentId);
			if (!existing) return current;
			let accepted = updateDocumentMetadata(existing, update);
			let known = latestDocuments.current.get(documentId);
			if (known) accepted = newestDocument(known, accepted);
			latestDocuments.current.set(documentId, accepted);
			if (onlyDocumentTimeChanged(existing, accepted)) return current;
			let documents = accepted.archivedAt && !accepted.parentChannelId
					&& !includeArchivedRef.current
				? removeLoadedDocument(current.documents, documentId)
				: updateLoadedDocument(current.documents, documentId, accepted);
			return documents === current.documents ? current : { ...current, documents };
		});
	}, []);
	let acceptLiveCounts = useCallback((counts: DecisionCounts) => {
		let known = liveCounts.current.get(counts.channelId);
		let latest = latestDocuments.current.get(counts.channelId);
		if (
			(known && known.revision > counts.revision) || staleDecisionCounts(latest, counts)
		) return false;
		liveCounts.current.set(counts.channelId, counts);
		if (latest) {
			latestDocuments.current.set(counts.channelId, acceptDecisionCounts(latest, counts));
		}
		return true;
	}, []);
	let acceptLiveTotal = useCallback((repositoryId: string, total: number) => {
		liveTotals.current.set(repositoryId, {
			updates: (liveTotals.current.get(repositoryId)?.updates ?? 0) + 1,
			total,
		});
	}, []);
	let updateDecisionCounts = useCallback((counts: DecisionCounts) => {
		if (!acceptLiveCounts(counts)) {
			// Dropping the frame also drops its total, which cannot be ordered against ours.
			totalConflict.current?.(counts.repositoryId);
			return;
		}
		acceptLiveTotal(counts.repositoryId, counts.repositoryUnanswered);
		setCatalogue(current => {
			let documents = applyDecisionCounts(current.documents, counts);
			return documents === current.documents ? current : { ...current, documents };
		});
	}, [acceptLiveCounts, acceptLiveTotal]);
	let updateDecisionSnapshot = useCallback((snapshot: DecisionSnapshot) => {
		for (let counts of snapshotDecisionCounts(snapshot)) acceptLiveCounts(counts);
		acceptLiveTotal(snapshot.repositoryId, snapshot.repositoryUnanswered);
		setCatalogue(current => {
			let documents = applyDecisionSnapshot(current.documents, snapshot);
			return documents === current.documents ? current : { ...current, documents };
		});
	}, [acceptLiveCounts, acceptLiveTotal]);
	let beginTotalRequest = useCallback((repositoryId: string) => {
		let updatesAtRequest = liveTotals.current.get(repositoryId)?.updates;
		return (total: number) => {
			let live = liveTotals.current.get(repositoryId);
			let settled = settleHttpTotal(live, updatesAtRequest, total);
			if (settled.conflict) totalConflict.current?.(repositoryId);
			if (settled.superseded) return;
			liveTotals.current.set(repositoryId, { updates: (live?.updates ?? 0) + 1, total });
			setCatalogue(current => {
				let documents = replaceProjectTotal(current.documents, repositoryId, total);
				return documents === current.documents ? current : { ...current, documents };
			});
		};
	}, []);
	let removeDocument = useCallback((documentId: string) => {
		latestDocuments.current.delete(documentId);
		for (let active of loads.current.values()) {
			active.queued = undefined;
			active.controller.abort();
		}
		loads.current.clear();
		setCatalogue(current => ({ ...current, documents: {} }));
	}, []);

	return {
		beginTotalRequest,
		loadMore,
		projects,
		refreshProject,
		removeDocument,
		updateDecisionCounts,
		updateDecisionSnapshot,
		updateDocument,
		upsertDocument,
	};
}
