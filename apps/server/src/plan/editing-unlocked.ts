import * as Service from "./service";

type Dependencies = {
	withDocumentLock: <T>(id: string, action: () => Promise<T>) => Promise<T>;
	opened: (id: string) => Service.Plan | undefined;
	wake: (plan: Service.Plan) => void;
	onError: (message: string, error: unknown) => void;
};

/** The production lock-release callback: an opened document's titles come back to life. */
export function createEditingUnlocked(deps: Dependencies): (id: string) => void {
	return id => {
		void deps.withDocumentLock(id, async () => {
			let opened = deps.opened(id);
			if (!opened) return;
			await Service.exclusive(opened, () => Service.activateTitles(opened));
			deps.wake(opened);
		}).catch(err => deps.onError("chopin: could not initialize unlocked document title -", err));
	};
}
