const fs = require("fs");

const MEMORY_LOG_INTERVAL_MS = 15 * 60 * 1000;

function logMemory(label) {
    const memory = process.memoryUsage();

    const mb = bytes =>
        `${(bytes / 1024 / 1024).toFixed(1)}MB`;

    let containerMemory = "N/A";
    let anonymousMemory = "N/A";
    let fileMemory = "N/A";

    try {
        const totalBytes = Number(
            fs.readFileSync(
                "/sys/fs/cgroup/memory.current",
                "utf8"
            ).trim()
        );

        containerMemory = mb(totalBytes);

        const stats = fs.readFileSync(
            "/sys/fs/cgroup/memory.stat",
            "utf8"
        );

        for (const line of stats.split("\n")) {
            const [name, value] = line.trim().split(/\s+/);

            if (name === "anon") {
                anonymousMemory = mb(Number(value));
            }

            if (name === "file") {
                fileMemory = mb(Number(value));
            }
        }
    } catch {
        // Cgroup metrics may be unavailable outside Railway.
    }

    console.log(
        `[MEMORY] ${label} | ` +
        `PID=${process.pid} | ` +
        `RSS=${mb(memory.rss)} | ` +
        `HeapUsed=${mb(memory.heapUsed)} | ` +
        `HeapTotal=${mb(memory.heapTotal)} | ` +
        `External=${mb(memory.external)} | ` +
        `ArrayBuffers=${mb(memory.arrayBuffers)} | ` +
        `Container=${containerMemory} | ` +
        `Anon=${anonymousMemory} | ` +
        `File=${fileMemory}`
    );
}

const {
    getBrowser,
    getContext
} = require("./browser");

const ENVIRONMENTS = require("../config/environments");

const ensureLoggedIn = require("./auth");

const monitorLiveness = require("../monitors/liveness");
const monitorTranscribe = require("../monitors/transcribe");
const monitorFraud = require("../monitors/fraud");

const LIVE_START_CHECK_INTERVAL_MS = Number(
    process.env.LIVE_START_CHECK_INTERVAL_MS || 15000
);

const LIVE_LOOP_DELAY_MS = Number(
    process.env.LIVE_LOOP_DELAY_MS || 1000
);

const LIVE_CHECK_TIMEOUT_MS = Number(
    process.env.LIVE_CHECK_TIMEOUT_MS || 60000
);

const PARALLEL_ENV_MONITOR = process.env.PARALLEL_ENV_MONITOR === "true";


function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
    let timeout;

    const timeoutPromise = new Promise((_, reject) => {
        timeout = setTimeout(() => {
            reject(new Error(`${label} timed out after ${ms / 1000}s`));
        }, ms);
    });

    return Promise.race([
        promise.finally(() => clearTimeout(timeout)),
        timeoutPromise
    ]);
}

async function startLiveWorker(deps) {

    console.log("[LIVE] Persistent browser mode enabled");
    //console.log("[LIVE] Worker initialized");
    
    console.log(`[LIVE] Environment execution mode ${PARALLEL_ENV_MONITOR ? "parallel" : "sequential"}`);

    const {
        getActiveWindowConfig,
        maybeSendWindowEvent,
        sendFlatline,
        formatKeynuaTime,
        sendPushover
    } = deps;

    let liveLoopRunning = false;
    
    let lastIdleMemoryLogAt = 0;

	logMemory("Worker initialized");

    console.log("[LIVE] Worker initialized");

    setInterval(async () => {
        const activeWindow = getActiveWindowConfig();

        if (!activeWindow) {
        const now = Date.now();

	        if (
	            !liveLoopRunning &&
	            now - lastIdleMemoryLogAt >= MEMORY_LOG_INTERVAL_MS
	        ) {
	            lastIdleMemoryLogAt = now;
	
	            logMemory("IDLE");
	        }
	
	        return;
	    }


        if (liveLoopRunning) {
            return;
        }

        liveLoopRunning = true;

        startLiveLoop({
            activeWindow,
            getActiveWindowConfig,
            maybeSendWindowEvent,
            sendFlatline,
            formatKeynuaTime,
            sendPushover,
            onStop: () => {
                liveLoopRunning = false;
            }
        }).catch(async error => {
            console.error("[LIVE] Fatal live loop error:", error);

            await sendPushover(
                "⚠️ Keynua Live Monitor Restarting",
                error.message
            );

            process.exit(1);
        });
    }, LIVE_START_CHECK_INTERVAL_MS);
}

async function startLiveLoop(options) {
    const {
        activeWindow,
        getActiveWindowConfig,
        maybeSendWindowEvent,
        sendFlatline,
        formatKeynuaTime,
        sendPushover,
        onStop
    } = options;
	
	let windowEndedNormally = false;
	let lastActiveMemoryLogAt = 0;
    let browser = null;
    const resources = [];

    console.log(
        `[LIVE] Starting live loop | ${activeWindow.window} ${activeWindow.start}-${activeWindow.end} | ${activeWindow.source}`
    );

    await maybeSendWindowEvent("heartbeat", activeWindow);

    try {
        logMemory("Before Chromium launch");

		browser = await getBrowser();
		
		console.log("[LIVE] Chromium browser started");
		
		logMemory("After Chromium launch");
	
        for (const env of ENVIRONMENTS) {
            const context = await getContext(browser, env);
            const page = await context.newPage();

            resources.push({
                env,
                context,
                page
            });

            console.log(`[LIVE] ${env.label} page initialized`);

            await page.goto(`${env.baseUrl}/liveness-detection-approval/`, {
                waitUntil: "domcontentloaded",
                timeout: 30000
            });

            await page.waitForTimeout(3000);

            await ensureLoggedIn(page, context, env);

            if (page.url().includes("/auth/login")) {
                throw new Error(`[${env.label}] Still on login page after live initialization.`);
            }

            console.log(`[LIVE] ${env.label} session ready`);
        }

        console.log("[LIVE] All environments initialized. Entering monitoring loop...");
        
        logMemory("After PROD/STG initialization");

        while (true) {
            const currentWindow = getActiveWindowConfig();
            
            const memoryNow = Date.now();

			if (
			    memoryNow - lastActiveMemoryLogAt >=
			    MEMORY_LOG_INTERVAL_MS
			) {
			    lastActiveMemoryLogAt = memoryNow;
			
			    logMemory("ACTIVE");
			}
		
            if (!currentWindow) {
                console.log("[LIVE] Active window ended. Stopping live loop.");
                windowEndedNormally = true;
                break;
            }

            const startedAt = Date.now();

            let retryNextPass = false;

            try {
                    await runEnvironmentPasses(
                        resources,
                        formatKeynuaTime,
                        sendPushover
                    );
            } catch (error) {
                if (error.code === "AUTH_RECOVERED") {
                    retryNextPass = true;

                    console.log(`[LIVE] ${error.message}`);
                    console.log(
                        "[LIVE] Authentication recovery completed. " +
                        "Deferring monitoring until the next pass."
                    );
                } else if (error.code === "AUTH_RECOVERY_FAILED") {
                    retryNextPass = true;

                    console.log(`[LIVE] ${error.message}`);
                    console.log(
                        "[LIVE] Authentication recovery could not be completed. " +
                        "Retrying on the next pass without restarting the service."
                    );
                } else if (error.code === "MONITOR_NAVIGATION_FAILED") {
					retryNextPass = true;
					
					console.log(`[LIVE] ${error.message}`);
					console.log("[LIVE] Page navigation failed temporarily. " + " Retrying on the next pass without restarting the service.");
                
                } else {
                    throw error;
                }
            }

            if (retryNextPass) {
                await sleep(LIVE_LOOP_DELAY_MS);
                continue;
            }

            const duration = ((Date.now() - startedAt) / 1000).toFixed(1);

            console.log(`[LIVE] Full pass completed in ${duration}s`);

            await sleep(LIVE_LOOP_DELAY_MS);
        }
    } finally {
        for (const resource of resources) {
            await resource.page.close().catch(() => {});
            await resource.context.close().catch(() => {});
        }

        if (browser) {
            await browser.close().catch(() => {});
        }
        
        logMemory("After Chromium close");

		const postCloseTimer = setTimeout(() => {
		    if (!getActiveWindowConfig()) {
		        logMemory("30 seconds after Chromium close");
		    }
		}, 30000);
		
		postCloseTimer.unref();
	
        //await maybeSendWindowEvent("flatline", activeWindow);
        try {
        	if (windowEndedNormally) {
    			await sendFlatline(activeWindow.window);
    			
    			console.log(`[LIVE] Flatline sent for ${activeWindow.window} window`);
			}
		} catch (error) {
				console.log(`[LIVE] Failed to send flatline: ${error.message}`);
		} finally {	
        	if (onStop) {
            	onStop();
        	}
        }

        console.log("[LIVE] Browser closed. Live loop stopped.");
    }
}

async function runEnvironmentPasses(
    resources,
    formatKeynuaTime,
    sendPushover
) {
    if (!PARALLEL_ENV_MONITOR) {
        for (const resource of resources) {
            await runEnvironmentLivePass({
                ...resource,
                formatKeynuaTime,
                sendPushover
            });
        }

        return;
    }

    const results = await Promise.allSettled(
        resources.map(resource =>
            runEnvironmentLivePass({
                ...resource,
                formatKeynuaTime,
                sendPushover
            })
        )
    );

    const failures = results
        .map((result, index) => ({
            result,
            resource: resources[index]
        }))
        .filter(({ result }) => result.status === "rejected");

    if (failures.length === 0) {
        return;
    }

    for (const failure of failures) {
        const error = failure.result.reason;
        const label = failure.resource.env.label;

        console.error(
            `[LIVE] [${label}] Parallel pass failed:`,
            error
        );
    }

    /*
     * Preserve the same recovery behavior used by the live loop.
     * Priority:
     * 1. AUTH_RECOVERY_FAILED
     * 2. AUTH_RECOVERED
     * 3. MONITOR_NAVIGATION_FAILED
     * 4. Any unexpected error
     */
     
    const recoverableCodes = new Set(["AUTH_RECOVERY_FAILED","AUTH_RECOVERED","MONITOR_NAVIGATION_FAILED"]);
    
    const unexpectedFailure = failures.find(({ result }) => !recoverableCodes.has(result.reason?.code));
    
    if (unexpectedFailure) {
    	throw unexpectedFailure.result.reason;
    }
    
    const prioritizedCodes = [
        "AUTH_RECOVERY_FAILED",
        "AUTH_RECOVERED",
        "MONITOR_NAVIGATION_FAILED"
    ];

    for (const code of prioritizedCodes) {
        const matchingFailure = failures.find(
            ({ result }) => result.reason?.code === code
        );

        if (matchingFailure) {
            throw matchingFailure.result.reason;
        }
    }

    throw failures[0].result.reason;
}

async function runEnvironmentLivePass(options) {
    const {
        env,
        page,
        formatKeynuaTime,
        sendPushover
    } = options;

    console.log(`[LIVE] ===== ${env.label} =====`);

    const livenessRequests = await withTimeout(
        monitorLiveness(page, env),
        LIVE_CHECK_TIMEOUT_MS,
        `${env.label} live liveness`
    );

    for (const request of livenessRequests) {
        await sendPushover(
            `🚨 [${env.label}] New Liveness ${request.location} Request`,
            `${request.location} - Created: ${formatKeynuaTime(request.createdAt)} CET\nRequest ID:\n${request.itemId}`
        );
    }

    console.log(
        `[LIVE] [${env.label}] Found ${livenessRequests.length} new liveness requests`
    );

    const transcribeRequests = await withTimeout(
        monitorTranscribe(page, env),
        LIVE_CHECK_TIMEOUT_MS,
        `${env.label} live transcribe`
    );

    for (const request of transcribeRequests) {
        await sendPushover(
            `🚨 [${env.label}] New Transcribe Request`,
            `Transcribe Created: ${formatKeynuaTime(request.createdAt)} CET\nRequest ID:\n${request.itemId}`
        );
    }

    console.log(
        `[LIVE] [${env.label}] Found ${transcribeRequests.length} new transcribe requests`
    );

    const fraudRequests = await withTimeout(
        monitorFraud(page, env),
        LIVE_CHECK_TIMEOUT_MS,
        `${env.label} live fraud`
    );

    for (const request of fraudRequests) {
        await sendPushover(
            `🚨 [${env.label}] New Fraud Detection Request`,
            `Fraud Created: ${formatKeynuaTime(request.createdAt)} CET\nRequest ID:\n${request.itemId}`
        );
    }

    console.log(
        `[LIVE] [${env.label}] Found ${fraudRequests.length} new fraud requests`
    );
}

module.exports = startLiveWorker;