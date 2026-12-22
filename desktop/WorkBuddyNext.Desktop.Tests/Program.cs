using System.Net;
using System.Text;
using System.Text.Json;

namespace WorkBuddyNext.Desktop.Tests;

internal sealed record CapturedRequest(
    string Method,
    string PathAndQuery,
    string RequestUri,
    string? Authorization,
    string? Body);

internal sealed class StubHandler : HttpMessageHandler
{
    public List<CapturedRequest> Requests { get; } = [];
    public Func<CapturedRequest, HttpResponseMessage> Responder { get; set; } =
        _ => Json(HttpStatusCode.OK, "{}");

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request,
        CancellationToken cancellationToken)
    {
        var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
        var captured = new CapturedRequest(
            request.Method.Method,
            request.RequestUri?.PathAndQuery ?? "",
            request.RequestUri?.AbsoluteUri ?? "",
            request.Headers.Authorization?.ToString(),
            body);
        Requests.Add(captured);
        return Responder(captured);
    }

    public static HttpResponseMessage Json(HttpStatusCode status, string json) => new(status)
    {
        Content = new StringContent(json, Encoding.UTF8, "application/json")
    };
}

internal static class Program
{
    private static int _failures;
    private static int _passed;

    public static async Task<int> Main()
    {
        await Run(nameof(HealthUsesBearer), HealthUsesBearer);
        await Run(nameof(ListTasksBuildsQuery), ListTasksBuildsQuery);
        await Run(nameof(ListTasksFilteredQueryBuildsPayload), ListTasksFilteredQueryBuildsPayload);
        await Run(nameof(ListTasksRejectsInvalidRanges), ListTasksRejectsInvalidRanges);
        await Run(nameof(CreateTaskSendsExplicitSelection), CreateTaskSendsExplicitSelection);
        await Run(nameof(TaskDetailEndpointsUseEncodedId), TaskDetailEndpointsUseEncodedId);
        await Run(nameof(EventQueryRejectsInvalidCursor), EventQueryRejectsInvalidCursor);
        await Run(nameof(ExportAndInfoEndpointsUseExpectedRoutes), ExportAndInfoEndpointsUseExpectedRoutes);
        await Run(nameof(ConfirmStopSendsEvidence), ConfirmStopSendsEvidence);
        await Run(nameof(ActionsSendRevisionAndAttempt), ActionsSendRevisionAndAttempt);
        await Run(nameof(ResumeSendsInputAndIdentity), ResumeSendsInputAndIdentity);
        await Run(nameof(ResumeRejectsMissingInput), ResumeRejectsMissingInput);
        await Run(nameof(ResumeMapsInputRequiredError), ResumeMapsInputRequiredError);
        await Run(nameof(ReviewSubmissionSendsPayload), ReviewSubmissionSendsPayload);
        await Run(nameof(ReviewRejectsInvalidArguments), ReviewRejectsInvalidArguments);
        await Run(nameof(ReviewMapsEvidenceStaleError), ReviewMapsEvidenceStaleError);
        await Run(nameof(WorkspacesUnsupportedMapsToGatewayException), WorkspacesUnsupportedMapsToGatewayException);
        await Run(nameof(ErrorResponseMapsToGatewayException), ErrorResponseMapsToGatewayException);
        await Run(nameof(ErrorFallbackMessageAndRequestIdHeader), ErrorFallbackMessageAndRequestIdHeader);
        await Run(nameof(InvalidJsonSuccessIsRejected), InvalidJsonSuccessIsRejected);
        await Run(nameof(TransportFailureMapsToNetworkError), TransportFailureMapsToNetworkError);
        await Run(nameof(TimeoutMapsToTimeoutError), TimeoutMapsToTimeoutError);
        await Run(nameof(CallerCancellationIsNotWrapped), CallerCancellationIsNotWrapped);
        await Run(nameof(UrlAndTokenValidation), UrlAndTokenValidation);
        await Run(nameof(InvalidUrlIsRejected), InvalidUrlIsRejected);
        await Run(nameof(TaskIdsAndAttemptsAreValidated), TaskIdsAndAttemptsAreValidated);
        await Run(nameof(TaskFilterMatchesStateAndSearch), TaskFilterMatchesStateAndSearch);

        Console.WriteLine(_failures == 0
            ? $"All {_passed} desktop gateway client tests passed."
            : $"{_failures} desktop gateway client test(s) failed; {_passed} passed.");
        return _failures == 0 ? 0 : 1;
    }

    private static async Task Run(string name, Func<Task> test)
    {
        try
        {
            await test();
            _passed++;
            Console.WriteLine($"PASS {name}");
        }
        catch (Exception ex)
        {
            _failures++;
            Console.WriteLine($"FAIL {name}: {ex.Message}");
        }
    }

    private static async Task HealthUsesBearer()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK,
                "{\"ok\":true,\"service\":\"workbuddy-executor-next\",\"version\":\"0.1.0\"}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765/", "secret", handler);
        var health = await client.GetHealthAsync();
        Assert(health.GetProperty("ok").GetBoolean(), "health ok");
        var request = handler.Requests.Single();
        Assert(request.Method == "GET", "method");
        Assert(request.PathAndQuery == "/health", "path");
        Assert(request.Authorization == "Bearer secret", "authorization header");
    }

    private static async Task ListTasksBuildsQuery()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK, "{\"tasks\":[],\"total\":0}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", null, handler);
        var result = await client.ListTasksAsync(50);
        Assert(result.GetProperty("total").GetInt32() == 0, "total");
        var request = handler.Requests.Single();
        Assert(request.PathAndQuery == "/workbench/v1/tasks?limit=50", "query path");
        Assert(request.Authorization is null, "no token means no authorization header");
    }

    private static async Task ListTasksFilteredQueryBuildsPayload()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK, "{\"tasks\":[],\"total\":0}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        await client.ListTasksAsync(new TaskListQuery
        {
            State = "needs review",
            ExecutorId = "exec/1&x",
            Limit = 25,
            Offset = 50
        });
        var request = handler.Requests.Single();
        Assert(request.Method == "GET", "method");
        Assert(request.PathAndQuery ==
               "/workbench/v1/tasks?limit=25&state=needs%20review&executorId=exec%2F1%26x&offset=50",
            "encoded filtered query");
        Assert(request.Body is null, "GET has no body");
    }

    private static async Task ListTasksRejectsInvalidRanges()
    {
        var handler = new StubHandler();
        using var client = new GatewayClient("http://127.0.0.1:18765", null, handler);
        await AssertThrowsAsync<ArgumentOutOfRangeException>(() => client.ListTasksAsync(0), "limit too low");
        await AssertThrowsAsync<ArgumentOutOfRangeException>(() => client.ListTasksAsync(501), "limit too high");
        await AssertThrowsAsync<ArgumentOutOfRangeException>(
            () => client.ListTasksAsync(new TaskListQuery { Limit = 0 }), "query limit too low");
        await AssertThrowsAsync<ArgumentOutOfRangeException>(
            () => client.ListTasksAsync(new TaskListQuery { Offset = -1 }), "negative offset");
        await AssertThrowsAsync<ArgumentOutOfRangeException>(
            () => client.ListTasksAsync(new TaskListQuery { Offset = 100001 }), "offset too high");
        await AssertThrowsAsync<ArgumentException>(
            () => client.ListTasksAsync(new TaskListQuery { State = "bad\nstate" }), "control character in state");
        Assert(handler.Requests.Count == 0, "invalid queries did not send requests");
    }

    private static async Task CreateTaskSendsExplicitSelection()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.Created, "{\"id\":\"task_1\",\"state\":\"queued\"}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        var contract = new Dictionary<string, object?>
        {
            ["title"] = "t",
            ["objective"] = "o",
            ["workspace"] = "C:\\work",
            ["scope"] = new[] { "**" },
            ["execution"] = new Dictionary<string, object?>
            {
                ["executorId"] = "exec-1",
                ["connectionId"] = "conn-1",
                ["providerId"] = "prov-1",
                ["modelId"] = "model-1",
                ["reasoningEffort"] = "high"
            }
        };
        var created = await client.CreateTaskAsync(contract);
        Assert(created.GetProperty("id").GetString() == "task_1", "created id");
        var request = handler.Requests.Single();
        Assert(request.Method == "POST" && request.PathAndQuery == "/workbench/v1/tasks", "create route");
        using var body = JsonDocument.Parse(request.Body ?? "{}");
        var root = body.RootElement;
        var operationId = root.GetProperty("operationId").GetString();
        Assert(Guid.TryParseExact(operationId, "N", out _), "operationId is a generated N-format GUID");
        var execution = root.GetProperty("contract").GetProperty("execution");
        Assert(execution.GetProperty("executorId").GetString() == "exec-1", "executor id");
        Assert(execution.GetProperty("connectionId").GetString() == "conn-1", "connection id");
        Assert(execution.GetProperty("providerId").GetString() == "prov-1", "provider id");
        Assert(execution.GetProperty("modelId").GetString() == "model-1", "model id");
        Assert(execution.GetProperty("reasoningEffort").GetString() == "high", "reasoning");
    }

    private static async Task TaskDetailEndpointsUseEncodedId()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK, "{\"ok\":true}")
        };
        using var client = new GatewayClient("http://127.0.0.1:3000", "secret", handler);
        const string taskId = "task/with space#1";
        var encoded = Uri.EscapeDataString(taskId);
        await client.GetTaskAsync(taskId);
        await client.GetTaskAttemptsAsync(taskId);
        await client.GetTaskReviewsAsync(taskId);
        await client.GetTaskChecksAsync(taskId);
        await client.GetTaskEventsAsync(taskId, after: 42, limit: 25);

        Assert(handler.Requests.Count == 5, "five GET detail requests");
        string[] paths =
        [
            $"/workbench/v1/tasks/{encoded}",
            $"/workbench/v1/tasks/{encoded}/attempts",
            $"/workbench/v1/tasks/{encoded}/reviews",
            $"/workbench/v1/tasks/{encoded}/checks",
            $"/workbench/v1/tasks/{encoded}/events?after=42&limit=25"
        ];
        for (var i = 0; i < paths.Length; i++)
        {
            Assert(handler.Requests[i].Method == "GET", $"detail method {i}");
            Assert(handler.Requests[i].PathAndQuery == paths[i], $"detail path {i}: {handler.Requests[i].PathAndQuery}");
            Assert(handler.Requests[i].Authorization == "Bearer secret", $"detail auth {i}");
            Assert(handler.Requests[i].Body is null, $"detail no body {i}");
        }
    }

    private static async Task EventQueryRejectsInvalidCursor()
    {
        var handler = new StubHandler();
        using var client = new GatewayClient("http://127.0.0.1:18765", null, handler);
        await AssertThrowsAsync<ArgumentOutOfRangeException>(
            () => client.GetTaskEventsAsync("task_1", -1, 500), "negative event cursor");
        await AssertThrowsAsync<ArgumentOutOfRangeException>(
            () => client.GetTaskEventsAsync("task_1", 0, 0), "event limit too low");
        await AssertThrowsAsync<ArgumentOutOfRangeException>(
            () => client.GetTaskEventsAsync("task_1", 0, 5001), "event limit too high");
        Assert(handler.Requests.Count == 0, "invalid event queries sent no request");
    }

    private static async Task ExportAndInfoEndpointsUseExpectedRoutes()
    {
        var handler = new StubHandler
        {
            Responder = request => StubHandler.Json(HttpStatusCode.OK,
                request.PathAndQuery.EndsWith("/export")
                    ? "{\"schemaVersion\":1,\"task\":{\"id\":\"task_1\"}}"
                    : "{}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        var exported = await client.ExportTaskAsync("task_1");
        Assert(exported.GetProperty("schemaVersion").GetInt32() == 1, "export payload");
        await client.GetModelsAsync();
        await client.GetQuotaAsync();
        await client.GetStatsAsync();
        await client.GetWorkspacesAsync();

        string[] paths =
        [
            "/workbench/v1/tasks/task_1/export",
            "/workbench/v1/models",
            "/workbench/v1/quota",
            "/workbench/v1/stats",
            "/workbench/v1/workspaces"
        ];
        Assert(handler.Requests.Count == paths.Length, "five info/export requests");
        for (var i = 0; i < paths.Length; i++)
        {
            Assert(handler.Requests[i].Method == "GET", $"info method {i}");
            Assert(handler.Requests[i].PathAndQuery == paths[i], $"info path {i}");
            Assert(handler.Requests[i].Authorization == "Bearer secret", $"info auth {i}");
        }
    }

    private static async Task ConfirmStopSendsEvidence()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK, "{\"state\":\"failed\"}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        await client.ConfirmStopAsync("task_1", "att_1", "checked process list");
        var request = handler.Requests.Single();
        Assert(request.Method == "POST", "method");
        Assert(request.PathAndQuery == "/workbench/v1/tasks/task_1/confirm-stop", "route");
        using var body = JsonDocument.Parse(request.Body ?? "{}");
        var root = body.RootElement;
        Assert(root.GetProperty("attemptId").GetString() == "att_1", "attempt id");
        var evidence = root.GetProperty("stopEvidence");
        Assert(evidence.GetProperty("confirmed").GetBoolean(), "confirmed");
        Assert(evidence.GetProperty("source").GetString() == "not_running", "source");
        Assert(evidence.GetProperty("note").GetString() == "checked process list", "note");
        Assert(evidence.GetProperty("actor").GetString() == "user", "actor");
        Assert(DateTimeOffset.TryParse(evidence.GetProperty("at").GetString(), out _), "at timestamp");
    }

    private static async Task ActionsSendRevisionAndAttempt()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK, "{\"id\":\"task_1\"}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        await client.CancelTaskAsync("task_1", 7, "att_1", "custom cancel");
        await client.ReworkTaskAsync("task_1", 8, "att_1", "custom rework");
        await client.AcceptTaskAsync("task_1", 9, "att_1", "rev_1");
        Assert(handler.Requests.Count == 3, "three requests");
        Assert(handler.Requests[0].PathAndQuery.EndsWith("/cancel"), "cancel route");
        Assert(handler.Requests[1].PathAndQuery.EndsWith("/rework"), "rework route");
        Assert(handler.Requests[2].PathAndQuery.EndsWith("/accept"), "accept route");
        for (var i = 0; i < handler.Requests.Count; i++)
        {
            using var body = JsonDocument.Parse(handler.Requests[i].Body ?? "{}");
            var root = body.RootElement;
            var operationId = root.GetProperty("operationId").GetString();
            Assert(Guid.TryParseExact(operationId, "N", out _), $"operation id {i}");
            Assert(root.GetProperty("expectedAttemptId").GetString() == "att_1", $"attempt id {i}");
            Assert(root.GetProperty("expectedRevision").GetInt64() == 7 + i, $"revision {i}");
        }
        using var cancelBody = JsonDocument.Parse(handler.Requests[0].Body ?? "{}");
        Assert(cancelBody.RootElement.GetProperty("reason").GetString() == "custom cancel", "cancel reason");
        using var reworkBody = JsonDocument.Parse(handler.Requests[1].Body ?? "{}");
        Assert(reworkBody.RootElement.GetProperty("reason").GetString() == "custom rework", "rework reason");
        using var acceptBody = JsonDocument.Parse(handler.Requests[2].Body ?? "{}");
        Assert(acceptBody.RootElement.GetProperty("reviewId").GetString() == "rev_1", "review id");
    }

    private static async Task ResumeSendsInputAndIdentity()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK, "{\"state\":\"queued\"}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        const string input = "continue\nline 2";
        await client.ResumeTaskAsync("task_1", 5, "att_1", input);
        var request = handler.Requests.Single();
        Assert(request.Method == "POST", "method");
        Assert(request.PathAndQuery == "/workbench/v1/tasks/task_1/resume", "route");
        using var body = JsonDocument.Parse(request.Body ?? "{}");
        var root = body.RootElement;
        Assert(Guid.TryParseExact(root.GetProperty("operationId").GetString(), "N", out _), "operationId");
        Assert(root.GetProperty("expectedRevision").GetInt64() == 5, "revision");
        Assert(root.GetProperty("expectedAttemptId").GetString() == "att_1", "attempt");
        Assert(root.GetProperty("input").GetString() == input, "resume input preserved");
    }

    private static async Task ResumeRejectsMissingInput()
    {
        var handler = new StubHandler();
        using var client = new GatewayClient("http://127.0.0.1:18765", null, handler);
        await AssertThrowsAsync<ArgumentException>(
            () => client.ResumeTaskAsync("task_1", 5, "att_1", ""), "empty input");
        await AssertThrowsAsync<ArgumentException>(
            () => client.ResumeTaskAsync("task_1", 5, "att_1", "   \n "), "whitespace input");
        await AssertThrowsAsync<ArgumentOutOfRangeException>(
            () => client.ResumeTaskAsync("task_1", 5, "att_1", new string('x', 100001)), "oversized input");
        await AssertThrowsAsync<ArgumentOutOfRangeException>(
            () => client.ResumeTaskAsync("task_1", -1, "att_1", "ok"), "negative revision");
        Assert(handler.Requests.Count == 0, "invalid resumes sent no request");
    }

    private static async Task ResumeMapsInputRequiredError()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json((HttpStatusCode)428,
                "{\"error\":{\"code\":\"INPUT_REQUIRED\",\"message\":\"Task is not waiting for input\"}}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        try
        {
            await client.ResumeTaskAsync("task_1", 3, "att_1", "input");
            throw new InvalidOperationException("expected GatewayException");
        }
        catch (GatewayException ex)
        {
            Assert(ex.StatusCode == 428, "428 status");
            Assert(ex.Code == "INPUT_REQUIRED", "INPUT_REQUIRED code");
            Assert(ex.Message == "Task is not waiting for input", "message");
        }
    }

    private static async Task ReviewSubmissionSendsPayload()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.Created,
                "{\"review\":{\"id\":\"rev_1\"},\"task\":{\"id\":\"task_1\"}}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        await client.SubmitReviewAsync("task_1", 11, "att_1", "failed",
            "  Looks correct.\nApproved.  ", " reviewer ", independent: false);
        var request = handler.Requests.Single();
        Assert(request.Method == "POST", "method");
        Assert(request.PathAndQuery == "/workbench/v1/tasks/task_1/reviews", "route");
        using var body = JsonDocument.Parse(request.Body ?? "{}");
        var root = body.RootElement;
        Assert(Guid.TryParseExact(root.GetProperty("operationId").GetString(), "N", out _), "operationId");
        Assert(root.GetProperty("expectedRevision").GetInt64() == 11, "revision");
        Assert(root.GetProperty("expectedAttemptId").GetString() == "att_1", "attempt");
        Assert(root.GetProperty("verdict").GetString() == "failed", "verdict");
        Assert(root.GetProperty("summary").GetString() == "Looks correct.\nApproved.", "trimmed summary");
        Assert(root.GetProperty("reviewer").GetString() == "reviewer", "trimmed reviewer");
        Assert(!root.GetProperty("independent").GetBoolean(), "independent boolean");
    }

    private static async Task ReviewRejectsInvalidArguments()
    {
        var handler = new StubHandler();
        using var client = new GatewayClient("http://127.0.0.1:18765", null, handler);
        await AssertThrowsAsync<ArgumentException>(() =>
            client.SubmitReviewAsync("task_1", 1, null, "PASSED", "summary", "reviewer"), "uppercase verdict");
        await AssertThrowsAsync<ArgumentException>(() =>
            client.SubmitReviewAsync("task_1", 1, null, "maybe", "summary", "reviewer"), "unknown verdict");
        await AssertThrowsAsync<ArgumentException>(() =>
            client.SubmitReviewAsync("task_1", 1, null, "passed", "  ", "reviewer"), "empty summary");
        await AssertThrowsAsync<ArgumentException>(() =>
            client.SubmitReviewAsync("task_1", 1, null, "passed", new string('x', 4001), "reviewer"),
            "oversized summary");
        await AssertThrowsAsync<ArgumentException>(() =>
            client.SubmitReviewAsync("task_1", 1, null, "passed", "summary", ""), "empty reviewer");
        await AssertThrowsAsync<ArgumentException>(() =>
            client.SubmitReviewAsync("task_1", 1, null, "passed", "summary", new string('x', 121)),
            "oversized reviewer");
        await AssertThrowsAsync<ArgumentException>(() =>
            client.SubmitReviewAsync("task_1", 1, null, "passed", "summary", "bad\nreviewer"),
            "control character in reviewer");
        Assert(handler.Requests.Count == 0, "invalid reviews sent no request");
    }

    private static async Task ReviewMapsEvidenceStaleError()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.Conflict,
                "{\"error\":{\"code\":\"EVIDENCE_STALE\",\"message\":\"Task revision is stale\"}}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        try
        {
            await client.SubmitReviewAsync("task_1", 3, "att_1", "passed", "ok", "reviewer");
            throw new InvalidOperationException("expected GatewayException");
        }
        catch (GatewayException ex)
        {
            Assert(ex.StatusCode == 409, "409 status");
            Assert(ex.Code == "EVIDENCE_STALE", "EVIDENCE_STALE code");
            Assert(ex.Message == "Task revision is stale", "message");
        }
    }

    private static async Task WorkspacesUnsupportedMapsToGatewayException()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.NotFound,
                "{\"error\":{\"code\":\"NOT_FOUND\",\"message\":\"No workspaces route\"}}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        try
        {
            await client.GetWorkspacesAsync();
            throw new InvalidOperationException("expected GatewayException");
        }
        catch (GatewayException ex)
        {
            Assert(ex.StatusCode == 404, "404 status");
            Assert(ex.Code == "NOT_FOUND", "NOT_FOUND code");
            Assert(ex.Message == "No workspaces route", "message");
        }
    }

    private static async Task ErrorResponseMapsToGatewayException()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.Conflict,
                "{\"error\":{\"code\":\"STOP_UNCONFIRMED\",\"message\":\"Stop is not confirmed\",\"requestId\":\"req_body\"}}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        try
        {
            await client.CancelTaskAsync("task_1", 1, null);
            throw new InvalidOperationException("expected GatewayException");
        }
        catch (GatewayException ex)
        {
            Assert(ex.StatusCode == 409, "status");
            Assert(ex.Code == "STOP_UNCONFIRMED", "code");
            Assert(ex.Message == "Stop is not confirmed", "message");
            Assert(ex.RequestId == "req_body", "body request id");
        }
    }

    private static async Task ErrorFallbackMessageAndRequestIdHeader()
    {
        var handler = new StubHandler
        {
            Responder = _ =>
            {
                var response = StubHandler.Json(HttpStatusCode.ServiceUnavailable, "<html>offline</html>");
                response.Headers.Add("X-Request-Id", "req_header");
                return response;
            }
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        try
        {
            await client.GetHealthAsync();
            throw new InvalidOperationException("expected GatewayException");
        }
        catch (GatewayException ex)
        {
            Assert(ex.StatusCode == 503, "status");
            Assert(ex.Code is null, "no code for non-JSON error");
            Assert(ex.Message == "Gateway returned HTTP 503", "fallback message");
            Assert(ex.RequestId == "req_header", "header request id");
        }
    }

    private static async Task InvalidJsonSuccessIsRejected()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK, "<html>not json</html>")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        try
        {
            await client.GetHealthAsync();
            throw new InvalidOperationException("expected GatewayException");
        }
        catch (GatewayException ex)
        {
            Assert(ex.StatusCode == 200, "response status");
            Assert(ex.Code == "INVALID_RESPONSE", "INVALID_RESPONSE code");
        }
    }

    private static async Task TransportFailureMapsToNetworkError()
    {
        var handler = new StubHandler
        {
            Responder = _ => throw new HttpRequestException("connection refused")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        try
        {
            await client.GetHealthAsync();
            throw new InvalidOperationException("expected GatewayTransportException");
        }
        catch (GatewayTransportException ex)
        {
            Assert(ex.Code == "NETWORK_ERROR", "NETWORK_ERROR code");
            Assert(ex.Message.Contains("connection refused", StringComparison.Ordinal), "inner message retained");
        }
    }

    private static async Task TimeoutMapsToTimeoutError()
    {
        var handler = new StubHandler
        {
            Responder = _ => throw new TaskCanceledException("simulated timeout", null, CancellationToken.None)
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        try
        {
            await client.GetHealthAsync();
            throw new InvalidOperationException("expected GatewayTransportException");
        }
        catch (GatewayTransportException ex)
        {
            Assert(ex.Code == "TIMEOUT", "TIMEOUT code");
        }
    }

    private static async Task CallerCancellationIsNotWrapped()
    {
        var handler = new StubHandler();
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        using var source = new CancellationTokenSource();
        source.Cancel();
        try
        {
            await client.GetHealthAsync(source.Token);
            throw new InvalidOperationException("expected OperationCanceledException");
        }
        catch (OperationCanceledException)
        {
            // Caller cancellation keeps its original semantics.
        }
    }

    private static async Task UrlAndTokenValidation()
    {
        var handler = new StubHandler();
        using (var client = new GatewayClient("  https://gateway.example:8443/ ", " secret ", handler))
        {
            await client.GetHealthAsync();
            Assert(handler.Requests.Single().RequestUri == "https://gateway.example:8443/health",
                "normalized URL used for request");
            Assert(handler.Requests.Single().Authorization == "Bearer secret", "trimmed token");
            Assert(client.BaseAddress.AbsoluteUri == "https://gateway.example:8443/", "base address");
        }

        string[] invalidUrls =
        [
            "",
            "   ",
            "ftp://example.invalid",
            "/relative",
            "https://user:pass@example.invalid",
            "https://example.invalid/?token=leak",
            "https://example.invalid/#fragment",
            "https://example.invalid/api",
            "https://example.invalid/bad path",
            "https://example.invalid\r\n/evil"
        ];
        foreach (var url in invalidUrls)
        {
            AssertThrows<ArgumentException>(() => new GatewayClient(url), $"invalid URL rejected: {url}");
        }

        string[] invalidTokens =
        [
            "bad\ntoken",
            "bad token",
            "Bearer secret",
            new string('x', 8193)
        ];
        foreach (var token in invalidTokens)
        {
            AssertThrows<ArgumentException>(() => new GatewayClient("http://127.0.0.1:18765", token),
                "invalid token rejected");
        }
        Assert(GatewayClient.TryNormalizeBaseAddress("http://127.0.0.1:18765", out _), "valid base URL");
        Assert(!GatewayClient.TryNormalizeBaseAddress("http://127.0.0.1:18765/extra", out _),
            "base URL path rejected");
    }

    private static Task InvalidUrlIsRejected()
    {
        AssertThrows<ArgumentException>(() => new GatewayClient("ftp://example.invalid"), "ftp URL rejected");
        return Task.CompletedTask;
    }

    private static async Task TaskIdsAndAttemptsAreValidated()
    {
        var handler = new StubHandler();
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        await AssertThrowsAsync<ArgumentException>(() => client.GetTaskAsync(" "), "blank task id");
        await AssertThrowsAsync<ArgumentException>(
            () => client.GetTaskEventsAsync("", 0, 500), "blank events task id");
        await AssertThrowsAsync<ArgumentException>(
            () => client.GetTaskAttemptsAsync("bad\nid"), "control in attempts id");
        await AssertThrowsAsync<ArgumentException>(
            () => client.GetTaskReviewsAsync("task_1\0bad"), "NUL in reviews id");
        await AssertThrowsAsync<ArgumentException>(
            () => client.GetTaskChecksAsync(new string('x', 257)), "oversize checks id");
        await AssertThrowsAsync<ArgumentException>(() => client.ExportTaskAsync(""), "blank export task id");
        await AssertThrowsAsync<ArgumentException>(
            () => client.CancelTaskAsync("task_1", 1, " att_1 "), "untrimmed attempt id");
        await AssertThrowsAsync<ArgumentException>(
            () => client.AcceptTaskAsync("task_1", 1, null, " "), "blank review id");
        Assert(handler.Requests.Count == 0, "invalid identifiers sent no requests");
    }

    private static Task TaskFilterMatchesStateAndSearch()
    {
        using var document = JsonDocument.Parse("""
        {
          "id": "task_9",
          "title": "Fix Login",
          "objective": "OAuth callback handling",
          "workspace": "C:\\repo",
          "state": "needs_review",
          "displayState": "needs_review",
          "execution": {
            "executorId": "exec-local",
            "modelId": "gpt-test",
            "reasoningEffort": "high"
          }
        }
        """);
        var task = document.RootElement;
        Assert(TaskListFilter.Matches(task, null, null), "no filters");
        Assert(TaskListFilter.Matches(task, "NEEDS_REVIEW", ""), "case-insensitive state");
        Assert(!TaskListFilter.Matches(task, "failed", null), "wrong state");
        Assert(TaskListFilter.Matches(task, "needs_review", "login"), "title search");
        Assert(TaskListFilter.Matches(task, null, "oauth"), "objective search");
        Assert(TaskListFilter.Matches(task, null, "gpt-test"), "model search");
        Assert(TaskListFilter.Matches(task, null, "exec-local"), "executor search");
        Assert(!TaskListFilter.Matches(task, null, "missing"), "missing search");
        Assert(!TaskListFilter.Matches(default, null, null), "non-object task");
        return Task.CompletedTask;
    }

    private static async Task AssertThrowsAsync<T>(Func<Task> action, string name) where T : Exception
    {
        try
        {
            await action();
        }
        catch (T)
        {
            return;
        }
        catch (Exception ex)
        {
            throw new InvalidOperationException(
                $"assertion failed: {name} (expected {typeof(T).Name}, got {ex.GetType().Name}: {ex.Message})");
        }
        throw new InvalidOperationException($"assertion failed: {name} (expected {typeof(T).Name}, no exception)");
    }

    private static void AssertThrows<T>(Action action, string name) where T : Exception
    {
        try
        {
            action();
        }
        catch (T)
        {
            return;
        }
        catch (Exception ex)
        {
            throw new InvalidOperationException(
                $"assertion failed: {name} (expected {typeof(T).Name}, got {ex.GetType().Name}: {ex.Message})");
        }
        throw new InvalidOperationException($"assertion failed: {name} (expected {typeof(T).Name}, no exception)");
    }

    private static void Assert(bool condition, string name)
    {
        if (!condition)
        {
            throw new InvalidOperationException($"assertion failed: {name}");
        }
    }
}
