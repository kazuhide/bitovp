import {
	createResourceAdmission,
	type ResourceAdmissionOptions,
	ResourceUnavailableError,
} from "./resource-admission";
import {
	type LocalResourceOptions,
	type LocalResourcePlan,
	planLocalResources,
	type ResourcePair,
} from "./resource-plan";
import { type LocalResources, readLocalResources } from "./resources";

export type LocalResourceUnit = LocalResourcePlan & {
	key: string;
	reservationBytes?: number;
};
export type LocalResourceReport = {
	cpuCapacity: number;
	memoryBudgetBytes?: number;
	controlReserveBytes: number;
	configured: LocalResourceOptions;
	units: LocalResourceUnit[];
	/** Shared execution activity across every session using this manager. */
	active: number;
	queued: number;
	maxObservedActive: number;
	maxObservedQueued: number;
};
export type LocalVmafResourceSession = {
	/** CPU-only work borrowing a whole-host Live preparation reservation. */
	preparationScope?: "exclusive-cpu";
	exclusivePrepared?<T>(
		key: string,
		work: (
			session: LocalVmafResourceSession,
			signal: AbortSignal,
			assertOwned: () => Promise<void>,
		) => Promise<T>,
	): Promise<T>;
	plan(pair: ResourcePair, pairCount: number): LocalResourcePlan;
	/** Lightweight descriptors may wait without preparing inputs or starting children. */
	descriptorConcurrency(pairCount: number): number;
	/** Hold one shared preparation permit through input cleanup, including scoring. */
	prepared<T>(key: string, work: () => Promise<T>): Promise<T>;
	run<T>(
		key: string,
		pair: ResourcePair,
		pairCount: number,
		work: (
			plan: LocalResourcePlan,
			runSignal: AbortSignal,
			assertOwned?: () => Promise<void>,
		) => Promise<T>,
		resolvePlan?: () => Promise<LocalResourcePlan>,
	): Promise<T>;
	report(): LocalResourceReport;
};
export type LocalVmafResources = {
	begin(signal: AbortSignal): LocalVmafResourceSession;
	jobCapacity?(): number;
};
/** Run bounded CPU-only quality work under the scoring manager's exclusive
 * reservation. Pass the granted signal to child processes and await their
 * close before returning. A callback can run sequential stages on this lease. */
export type LocalQualityWork = <T>(
	estimatedBytes: number,
	signal: AbortSignal,
	work: (signal: AbortSignal, assertOwned: () => Promise<void>) => Promise<T>,
	admission?: ResourceAdmissionOptions,
) => Promise<T>;
export type SharedLocalVmafResources = LocalVmafResources & {
	jobCapacity(): number;
	runCpuWork: LocalQualityWork;
};
function copyUnit(unit: LocalResourceUnit): LocalResourceUnit {
	return {
		...unit,
		...(unit.gpu ? { gpu: { ...unit.gpu } } : {}),
		...(unit.reasons ? { reasons: [...unit.reasons] } : {}),
	};
}
type PreparationWaiter = {
	signal: AbortSignal;
	resolve(release: () => void): void;
	reject(error: unknown): void;
	cancel(): void;
};

/** VOD and Live sessions share preparation and memory reservations. The optional
 * executor owns execution admission completely, including cross-worker leases. */
export function createLocalVmafResources(
	options: LocalResourceOptions & {
		readResources?: () => LocalResources;
		onDiagnostic?: (message: string) => void;
		execute?: <T>(
			plan: LocalResourcePlan,
			signal: AbortSignal,
			work: (
				signal: AbortSignal,
				assertOwned: () => Promise<void>,
			) => Promise<T>,
			admission?: ResourceAdmissionOptions,
		) => Promise<T>;
	} = {},
): SharedLocalVmafResources {
	const read = options.readResources ?? readLocalResources;
	let fallbackReported = false;
	let snapshot: LocalResources | undefined;
	let admission: ReturnType<typeof createResourceAdmission> | undefined;
	let busy = 0,
		preparationCapacity = 1,
		preparationActive = 0;
	let active = 0,
		pendingRuns = 0,
		maxObservedActive = 0,
		maxObservedQueued = 0;
	const queue: PreparationWaiter[] = [];
	const queued = () => pendingRuns + queue.length;
	const observeQueue = () => {
		maxObservedQueued = Math.max(maxObservedQueued, queued());
	};
	function potential() {
		const current = snapshot as LocalResources;
		const cpu = Math.max(
			1,
			Math.floor(options.concurrency ?? current.cpuCapacity),
		);
		// The smallest legacy working-set class bounds preparation fan-out only;
		// execution still reserves the actual comparison's full estimate.
		const memory =
			current.budgetBytes === undefined
				? options.concurrency !== undefined && options.threads !== undefined
					? cpu
					: 1
				: Math.max(1, Math.floor(current.budgetBytes / (320 * 1024 ** 2)));
		return Math.max(1, Math.min(32, cpu, memory));
	}
	function sharedPreparationCapacity() {
		// Parents may have one mirror or use different scoring devices. Keep
		// a small preparation pool independent of that comparison's capacity;
		// the shared executor still admits every actual CPU/RAM/GPU request.
		if (!options.execute || !snapshot?.budgetBytes) return 1;
		const cores = Math.max(1, Math.floor(snapshot.cpuCapacity));
		return Math.min(3, cores, potential());
	}
	function refresh() {
		if (snapshot && busy > 0) return;
		const current = read();
		// Planning against physical capacity prevents an active child's own RAM
		// from turning the next valid comparison into an impossible estimate.
		snapshot = {
			...current,
			budgetBytes:
				current.memoryLimitBytes !== undefined
					? Math.max(0, current.memoryLimitBytes - current.reserveBytes)
					: current.budgetBytes,
		};
		admission =
			!options.execute && snapshot.budgetBytes !== undefined
				? createResourceAdmission({
						capacityBytes: snapshot.budgetBytes,
						availableBytes: () => read().budgetBytes,
						accountUnmaterializedReservations: true,
					})
				: undefined;
		preparationCapacity = Math.max(
			sharedPreparationCapacity(),
			Math.min(preparationCapacity, potential()),
		);
	}
	function remove(waiter: PreparationWaiter) {
		const index = queue.indexOf(waiter);
		if (index >= 0) queue.splice(index, 1);
		waiter.signal.removeEventListener("abort", waiter.cancel);
	}
	function drain() {
		while (queue.length && preparationActive < preparationCapacity) {
			const waiter = queue[0] as PreparationWaiter;
			remove(waiter);
			if (waiter.signal.aborted) {
				waiter.reject(waiter.signal.reason);
				continue;
			}
			preparationActive++;
			let released = false;
			waiter.resolve(() => {
				if (released) return;
				released = true;
				preparationActive--;
				drain();
			});
		}
		observeQueue();
	}
	function prepare(signal: AbortSignal) {
		return new Promise<() => void>((resolve, reject) => {
			if (signal.aborted) return reject(signal.reason);
			const waiter: PreparationWaiter = {
				signal,
				resolve,
				reject,
				cancel: () => {
					remove(waiter);
					reject(signal.reason);
					drain();
				},
			};
			signal.addEventListener("abort", waiter.cancel, { once: true });
			queue.push(waiter);
			drain();
		});
	}
	function executePlan<T>(
		plan: LocalResourcePlan,
		signal: AbortSignal,
		launch: (
			signal: AbortSignal,
			assertOwned?: () => Promise<void>,
		) => Promise<T>,
		admissionOptions?: ResourceAdmissionOptions,
	) {
		if (options.execute)
			return options.execute(plan, signal, launch, admissionOptions);
		if (!admission) throw new ResourceUnavailableError("unknown");
		return admission.run(
			plan.estimatedBytes,
			signal,
			() => launch(signal),
			plan.exclusive,
			admissionOptions,
		);
	}
	return {
		jobCapacity: () => {
			refresh();
			return preparationCapacity;
		},
		async runCpuWork(estimatedBytes, signal, work, admissionOptions) {
			signal.throwIfAborted();
			refresh();
			const baseline = snapshot as LocalResources;
			const available = read().budgetBytes;
			const budget = baseline.budgetBytes;
			if (
				budget === undefined ||
				!Number.isFinite(budget) ||
				available === undefined ||
				!Number.isFinite(available)
			)
				throw new ResourceUnavailableError("unknown");
			if (
				!Number.isSafeInteger(estimatedBytes) ||
				estimatedBytes <= 0 ||
				estimatedBytes > budget
			)
				throw new ResourceUnavailableError("estimate");
			const plan: LocalResourcePlan = {
				threads: 1,
				decoderThreads: 1,
				concurrency: 1,
				estimatedBytes,
				exclusive: true,
				manualFallback: false,
				cpuChargePerComparison: baseline.cpuCapacity,
			};
			busy++;
			pendingRuns++;
			observeQueue();
			let waiting = true;
			try {
				return await executePlan(
					plan,
					signal,
					async (runSignal, assertOwned) => {
						pendingRuns--;
						waiting = false;
						active++;
						maxObservedActive = Math.max(maxObservedActive, active);
						const check = async () => {
							runSignal.throwIfAborted();
							await assertOwned?.();
							runSignal.throwIfAborted();
						};
						try {
							await check();
							const result = await work(runSignal, check);
							await check();
							return result;
						} finally {
							active--;
						}
					},
					admissionOptions,
				);
			} finally {
				if (waiting) pendingRuns--;
				busy--;
			}
		},
		begin(signal) {
			refresh();
			let sessionSnapshot = snapshot as LocalResources;
			const units: LocalResourceUnit[] = [];
			const session: LocalVmafResourceSession = {
				plan: (pair, count) =>
					planLocalResources(snapshot as LocalResources, pair, options, count),
				descriptorConcurrency: (count) =>
					Math.max(
						1,
						Math.min(
							Number.isSafeInteger(count) && count > 0 ? count : 1,
							potential(),
						),
					),
				async prepared(_key, work) {
					signal.throwIfAborted();
					busy++;
					let release: (() => void) | undefined;
					try {
						release = await prepare(signal);
						signal.throwIfAborted();
						return await work();
					} finally {
						busy--;
						release?.();
					}
				},
				async exclusivePrepared(_key, work) {
					signal.throwIfAborted();
					busy++;
					let release: (() => void) | undefined,
						waiting = false;
					try {
						release = await prepare(signal);
						signal.throwIfAborted();
						pendingRuns++;
						waiting = true;
						observeQueue();
						const budget = sessionSnapshot.budgetBytes;
						// This is only a minimum headroom floor, not an estimate of
						// unknown preparation RAM. The ledger owns the whole host.
						const plan: LocalResourcePlan = {
							threads: options.threads ?? 1,
							decoderThreads: 1,
							concurrency: 1,
							estimatedBytes: budget === undefined ? 0 : 320 * 1024 ** 2,
							exclusive: true,
							manualFallback: budget === undefined,
							cpuChargePerComparison: sessionSnapshot.cpuCapacity,
						};
						const launch = async (
							leaseSignal: AbortSignal,
							assertOwned?: () => Promise<void>,
						) => {
							const runSignal =
								leaseSignal === signal
									? signal
									: AbortSignal.any([signal, leaseSignal]);
							const check = async () => {
								runSignal.throwIfAborted();
								await assertOwned?.();
								runSignal.throwIfAborted();
							};
							await check();
							pendingRuns--;
							waiting = false;
							active++;
							maxObservedActive = Math.max(maxObservedActive, active);
							const cpuPlan = (pair: ResourcePair) => {
								if (pair.scoringBackend)
									throw new Error("Exclusive Live preparation is CPU-only");
								return {
									...planLocalResources(sessionSnapshot, pair, options, 1),
									concurrency: 1,
									exclusive: true,
								};
							};
							const scoped: LocalVmafResourceSession = {
								...session,
								preparationScope: "exclusive-cpu",
								exclusivePrepared: undefined,
								plan: cpuPlan,
								descriptorConcurrency: () => 1,
								prepared: async (_key, child) => {
									await check();
									const value = await child();
									await check();
									return value;
								},
								run: async (key, pair, _count, child, resolvePlan) => {
									await check();
									if (resolvePlan)
										throw new Error(
											"A resource resolver cannot acquire a nested Live preparation lease",
										);
									const selected = cpuPlan(pair);
									const available = read().budgetBytes;
									if (
										!selected.manualFallback &&
										(available === undefined ||
											!Number.isFinite(available) ||
											selected.estimatedBytes > available)
									)
										throw new ResourceUnavailableError("headroom");
									units.push(
										copyUnit({
											key,
											...selected,
											...(budget === undefined
												? {}
												: { reservationBytes: budget }),
										}),
									);
									const value = await child(selected, runSignal, check);
									await check();
									return value;
								},
							};
							try {
								const value = await work(scoped, runSignal, check);
								await check();
								return value;
							} finally {
								active--;
							}
						};
						if (options.execute)
							return await options.execute(plan, signal, launch);
						if (admission)
							return await admission.run(
								plan.estimatedBytes,
								signal,
								() => launch(signal),
								true,
							);
						return await launch(signal);
					} finally {
						if (waiting) pendingRuns--;
						busy--;
						release?.();
					}
				},
				async run(key, pair, count, work, resolvePlan) {
					signal.throwIfAborted();
					busy++;
					pendingRuns++;
					observeQueue();
					let waiting = true;
					try {
						sessionSnapshot = snapshot as LocalResources;
						// Calibration resolves and releases its own reservation before
						// this comparison acquires execution capacity.
						const plan = resolvePlan
							? await resolvePlan()
							: planLocalResources(sessionSnapshot, pair, options, count);
						signal.throwIfAborted();
						if (
							![plan.threads, plan.concurrency].every(
								(n) => Number.isSafeInteger(n) && n > 0,
							) ||
							!Number.isSafeInteger(plan.estimatedBytes) ||
							plan.estimatedBytes < 0
						)
							throw new ResourceUnavailableError("estimate");
						preparationCapacity = Math.max(
							sharedPreparationCapacity(),
							Math.min(plan.concurrency, potential()),
						);
						drain();
						const launch = async (
							runSignal: AbortSignal,
							assertOwned?: () => Promise<void>,
						) => {
							runSignal.throwIfAborted();
							pendingRuns--;
							waiting = false;
							active++;
							maxObservedActive = Math.max(maxObservedActive, active);
							units.push(
								copyUnit({
									key,
									...plan,
									...(!options.execute &&
									sessionSnapshot.budgetBytes !== undefined
										? {
												reservationBytes: plan.exclusive
													? sessionSnapshot.budgetBytes
													: plan.estimatedBytes,
											}
										: {}),
								}),
							);
							try {
								return await work(plan, runSignal, assertOwned);
							} finally {
								active--;
							}
						};
						if (options.execute || !plan.manualFallback)
							return await executePlan(plan, signal, launch);
						if (!fallbackReported) {
							fallbackReported = true;
							(options.onDiagnostic ?? console.warn)(
								"Manual quality resource settings are active; available memory could not be detected, so automatic memory admission is unavailable.",
							);
						}
						return await launch(signal);
					} finally {
						if (waiting) pendingRuns--;
						busy--;
					}
				},
				report: () => ({
					cpuCapacity: sessionSnapshot.cpuCapacity,
					memoryBudgetBytes: sessionSnapshot.budgetBytes,
					controlReserveBytes: sessionSnapshot.reserveBytes,
					configured: {
						...(options.concurrency !== undefined
							? { concurrency: options.concurrency }
							: {}),
						...(options.threads !== undefined
							? { threads: options.threads }
							: {}),
					},
					units: units.map(copyUnit),
					active,
					queued: queued(),
					maxObservedActive,
					maxObservedQueued,
				}),
			};
			return session;
		},
	};
}
