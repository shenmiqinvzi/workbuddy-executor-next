using System.Text.Json;

namespace WorkBuddyNext.Desktop;

/// <summary>Client-side task filtering and free-text search over gateway task views.</summary>
public static class TaskListFilter
{
    private static readonly string[] SearchProperties =
    [
        "id", "title", "objective", "workspace", "state", "displayState", "executorId", "modelId"
    ];

    private static readonly string[] ExecutionSearchProperties =
    [
        "executorId", "connectionId", "providerId", "modelId", "reasoningEffort"
    ];

    public static bool Matches(JsonElement task, string? state, string? search)
    {
        if (task.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        if (!string.IsNullOrWhiteSpace(state))
        {
            var wanted = state.Trim();
            var actualState = GetString(task, "state");
            var displayState = GetString(task, "displayState");
            if (!string.Equals(actualState, wanted, StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(displayState, wanted, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
        }

        if (string.IsNullOrWhiteSpace(search))
        {
            return true;
        }

        var needle = search.Trim();
        foreach (var property in SearchProperties)
        {
            if (GetString(task, property)?.Contains(needle, StringComparison.OrdinalIgnoreCase) == true)
            {
                return true;
            }
        }

        if (task.TryGetProperty("execution", out var execution) && execution.ValueKind == JsonValueKind.Object)
        {
            foreach (var property in ExecutionSearchProperties)
            {
                if (GetString(execution, property)?.Contains(needle, StringComparison.OrdinalIgnoreCase) == true)
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static string? GetString(JsonElement element, string property)
    {
        if (!element.TryGetProperty(property, out var value))
        {
            return null;
        }
        return value.ValueKind switch
        {
            JsonValueKind.String => value.GetString(),
            JsonValueKind.Number => value.GetRawText(),
            _ => null
        };
    }
}
