using System.Net;
using System.Text;
using System.Text.Json;

namespace WorkBuddyNext.Desktop.Tests;

internal sealed record CapturedRequest(string Method, string PathAndQuery, string? Authorization, string? Body);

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

    public static async Task<int> Main()
    {
        await Run(nameof(HealthUsesBearer), HealthUsesBearer);
        await Run(nameof(ListTasksBuildsQuery), ListTasksBuildsQuery);
        await Run(nameof(CreateTaskSendsExplicitSelection), CreateTaskSendsExplicitSelection);
        await Run(nameof(ConfirmStopSendsEvidence), ConfirmStopSendsEvidence);
        await Run(nameof(ActionsSendRevisionAndAttempt), ActionsSendRevisionAndAttempt);
        await Run(nameof(ErrorResponseMapsToGatewayException), ErrorResponseMapsToGatewayException);
        await Run(nameof(InvalidUrlIsRejected), InvalidUrlIsRejected);

        Console.WriteLine(_failures == 0
            ? "All desktop gateway client tests passed."
            : $"{_failures} desktop gateway client test(s) failed.");
        return _failures == 0 ? 0 : 1;
    }

    private static async Task Run(string name, Func<Task> test)
    {
        try
        {
            await test();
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
        Assert(!string.IsNullOrWhiteSpace(root.GetProperty("operationId").GetString()), "operationId");
        var execution = root.GetProperty("contract").GetProperty("execution");
        Assert(execution.GetProperty("executorId").GetString() == "exec-1", "executor id");
        Assert(execution.GetProperty("modelId").GetString() == "model-1", "model id");
        Assert(execution.GetProperty("reasoningEffort").GetString() == "high", "reasoning");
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
    }

    private static async Task ActionsSendRevisionAndAttempt()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.OK, "{\"id\":\"task_1\"}")
        };
        using var client = new GatewayClient("http://127.0.0.1:18765", "secret", handler);
        await client.CancelTaskAsync("task_1", 7, "att_1");
        await client.ReworkTaskAsync("task_1", 8, "att_1");
        await client.AcceptTaskAsync("task_1", 9, "att_1");
        Assert(handler.Requests.Count == 3, "three requests");
        Assert(handler.Requests[0].PathAndQuery.EndsWith("/cancel"), "cancel route");
        Assert(handler.Requests[1].PathAndQuery.EndsWith("/rework"), "rework route");
        Assert(handler.Requests[2].PathAndQuery.EndsWith("/accept"), "accept route");
        foreach (var request in handler.Requests)
        {
            using var body = JsonDocument.Parse(request.Body ?? "{}");
            var root = body.RootElement;
            Assert(!string.IsNullOrWhiteSpace(root.GetProperty("operationId").GetString()), "operation id");
            Assert(root.GetProperty("expectedAttemptId").GetString() == "att_1", "attempt id");
            Assert(root.TryGetProperty("expectedRevision", out _), "revision present");
        }
    }

    private static async Task ErrorResponseMapsToGatewayException()
    {
        var handler = new StubHandler
        {
            Responder = _ => StubHandler.Json(HttpStatusCode.Conflict,
                "{\"error\":{\"code\":\"STOP_UNCONFIRMED\",\"message\":\"Stop is not confirmed\"}}")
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
        }
    }

    private static Task InvalidUrlIsRejected()
    {
        try
        {
            using var _ = new GatewayClient("ftp://example.invalid");
            throw new InvalidOperationException("expected ArgumentException");
        }
        catch (ArgumentException)
        {
            return Task.CompletedTask;
        }
    }

    private static void Assert(bool condition, string name)
    {
        if (!condition)
        {
            throw new InvalidOperationException($"assertion failed: {name}");
        }
    }
}
