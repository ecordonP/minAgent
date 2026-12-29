import { performance } from "node:perf_hooks";

function percentile(values, p) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

export function createSessionMetrics({ now = () => performance.now(), cpuUsage = (previous) => process.cpuUsage(previous), memoryUsage = () => process.memoryUsage() } = {}) {
	const startTime = now();
	const startCpu = cpuUsage();
	const counters = {
		requests: 0,
		failedRequests: 0,
		retries: 0,
		rateLimitHits: 0,
		promptTokens: 0,
		completionTokens: 0,
		cachedPromptTokens: 0,
		estimatedRequests: 0,
		attachedFiles: 0,
		attachedImages: 0,
		attachmentBytes: 0,
		filesRead: 0,
		filesWritten: 0,
		filesEdited: 0,
	};
	const responseTimes = [];
	return {
		recordRequest({ promptTokens, completionTokens, cachedPromptTokens = 0, estimated, durationMs }) {
			counters.requests += 1;
			counters.promptTokens += promptTokens;
			counters.completionTokens += completionTokens;
			counters.cachedPromptTokens += cachedPromptTokens;
			if (estimated) counters.estimatedRequests += 1;
			responseTimes.push(durationMs);
		},
		recordRetry(status) {
			counters.retries += 1;
			if (status === 429) counters.rateLimitHits += 1;
		},
		recordFailedRequest(error) {
			counters.failedRequests += 1;
			if (error?.status === 429) counters.rateLimitHits += 1;
		},
		recordAttachments({ files = 0, images = 0, bytes = 0 }) {
			counters.attachedFiles += files;
			counters.attachedImages += images;
			counters.attachmentBytes += bytes;
		},
		recordToolSuccess(name) {
			if (name === "read_file") counters.filesRead += 1;
			else if (name === "write_file") counters.filesWritten += 1;
			else if (name === "edit_file") counters.filesEdited += 1;
		},
		snapshot() {
			const uptimeMs = now() - startTime;
			const cpu = cpuUsage(startCpu);
			const totalResponseMs = responseTimes.reduce((sum, value) => sum + value, 0);
			return {
				...counters,
				totalResponseMs,
				averageResponseMs: responseTimes.length > 0 ? totalResponseMs / responseTimes.length : 0,
				p95ResponseMs: percentile(responseTimes, 95),
				p99ResponseMs: percentile(responseTimes, 99),
				uptimeMs,
				// Average since startup, as a percentage of one core.
				cpuPercent: uptimeMs > 0 ? ((cpu.user + cpu.system) / 1000 / uptimeMs) * 100 : 0,
				memory: memoryUsage(),
			};
		},
	};
}
