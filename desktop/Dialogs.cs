using System.Text.Json;

namespace WorkBuddyNext.Desktop;

internal sealed class ModelChoice
{
    public string ExecutorId { get; init; } = "";
    public string ConnectionId { get; init; } = "";
    public string ProviderId { get; init; } = "";
    public string ModelId { get; init; } = "";
    public string[] ReasoningEfforts { get; init; } = [];
    public string PriceText { get; init; } = "";
    public string? UnavailableReason { get; init; }
    public string Display { get; init; } = "";

    public override string ToString() => Display;
}

internal sealed class NewTaskForm : Form
{
    private readonly TextBox _title = new();
    private readonly TextBox _objective = new() { Multiline = true, ScrollBars = ScrollBars.Vertical };
    private readonly ComboBox _workspace = new() { DropDownStyle = ComboBoxStyle.DropDown };
    private readonly TextBox _scope = new() { Text = "**" };
    private readonly ComboBox _model = new() { DropDownStyle = ComboBoxStyle.DropDownList };
    private readonly ComboBox _reasoning = new() { DropDownStyle = ComboBoxStyle.DropDownList, Enabled = false };
    private readonly Label _pricing = new() { AutoSize = true, MaximumSize = new Size(520, 0) };
    private readonly CheckBox _confirm = new()
    {
        AutoSize = true,
        MaximumSize = new Size(520, 0),
        Text = "Select a model and reasoning effort, then confirm the displayed pricing."
    };

    public IDictionary<string, object?> Contract { get; private set; } = new Dictionary<string, object?>();

    public NewTaskForm(JsonElement modelsRoot, JsonElement? workspacesRoot = null, string? workspaceNotice = null)
    {
        Text = "New task — explicit model, reasoning and cost";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ClientSize = new Size(680, 660);
        Font = new Font("Segoe UI", 9F);

        var table = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            Padding = new Padding(12),
            AutoScroll = true
        };
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 130));
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        Controls.Add(table);

        AddRow(table, "Title", _title);
        AddRow(table, "Objective", _objective, 105);
        AddRow(table, "Workspace", _workspace);

        WorkspaceChoiceReader.LoadSuggestions(workspacesRoot).ForEach(path => _workspace.Items.Add(path));
        if (string.IsNullOrWhiteSpace(workspaceNotice))
        {
            workspaceNotice = _workspace.Items.Count > 0
                ? "Choose a configured root or enter an allowed workspace path."
                : "No workspace suggestions were returned; enter an allowed workspace path.";
        }
        else if (_workspace.Items.Count > 0)
        {
            workspaceNotice = $"{workspaceNotice} Suggestions from GET /workspaces are available in the list.";
        }
        AddRow(table, "", new Label
        {
            Text = workspaceNotice,
            AutoSize = true,
            MaximumSize = new Size(520, 0),
            ForeColor = SystemColors.GrayText
        }, 34);

        AddRow(table, "Scope (comma separated)", _scope, 44);

        var choices = ReadModels(modelsRoot);
        foreach (var choice in choices)
        {
            _model.Items.Add(choice);
        }
        _model.SelectedIndex = -1;
        _model.SelectedIndexChanged += (_, _) =>
        {
            _reasoning.Items.Clear();
            _confirm.Checked = false;
            if (_model.SelectedItem is not ModelChoice selected)
            {
                _reasoning.Enabled = false;
                _pricing.Text = "Choose a model to display its advertised reasoning efforts and pricing.";
                UpdateConfirmationText();
                return;
            }

            foreach (var effort in selected.ReasoningEfforts)
            {
                _reasoning.Items.Add(effort);
            }
            _reasoning.SelectedIndex = -1;
            _reasoning.Enabled = _reasoning.Items.Count > 0;
            _pricing.Text = selected.UnavailableReason is null
                ? selected.PriceText
                : $"Unavailable: {selected.UnavailableReason}. {selected.PriceText}";
            UpdateConfirmationText();
        };
        _reasoning.SelectedIndexChanged += (_, _) =>
        {
            _confirm.Checked = false;
            UpdateConfirmationText();
        };

        AddRow(table, "Model", _model);
        AddRow(table, "Reasoning effort", _reasoning);
        AddRow(table, "Pricing", _pricing, 58);
        AddRow(table, "", _confirm, 58);

        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            FlowDirection = FlowDirection.RightToLeft,
            Padding = new Padding(8),
            Height = 48
        };
        var cancel = new Button { Text = "Cancel", DialogResult = DialogResult.Cancel, Width = 90 };
        var create = new Button { Text = "Create", Width = 100 };
        create.Click += (_, _) => TryCreate();
        buttons.Controls.Add(cancel);
        buttons.Controls.Add(create);
        Controls.Add(buttons);
        AcceptButton = create;
        CancelButton = cancel;
    }

    private static void AddRow(TableLayoutPanel table, string label, Control control, int height = 32)
    {
        var row = table.RowCount++;
        table.RowStyles.Add(new RowStyle(SizeType.Absolute, height));
        table.Controls.Add(new Label { Text = label, AutoSize = true, Anchor = AnchorStyles.Left }, 0, row);
        control.Dock = DockStyle.Fill;
        table.Controls.Add(control, 1, row);
    }

    private void UpdateConfirmationText()
    {
        if (_model.SelectedItem is ModelChoice choice && _reasoning.SelectedItem is string effort)
        {
            _confirm.Text =
                $"I explicitly selected {choice.ExecutorId} / {choice.ModelId} with reasoning '{effort}' " +
                "and reviewed the pricing above. Pricing shown as unknown is not treated as free.";
        }
        else
        {
            _confirm.Text =
                "I will explicitly select a model and reasoning effort and review the pricing before creating.";
        }
    }

    private static List<ModelChoice> ReadModels(JsonElement root)
    {
        var result = new List<ModelChoice>();
        if (root.ValueKind != JsonValueKind.Object ||
            !root.TryGetProperty("models", out var models) ||
            models.ValueKind != JsonValueKind.Array)
        {
            return result;
        }

        foreach (var model in models.EnumerateArray())
        {
            if (model.ValueKind != JsonValueKind.Object)
            {
                continue;
            }
            if (model.TryGetProperty("executorEnabled", out var enabled) &&
                enabled.ValueKind == JsonValueKind.False)
            {
                continue;
            }

            var efforts = new List<string>();
            var seenEfforts = new HashSet<string>(StringComparer.Ordinal);
            if (model.TryGetProperty("reasoningEfforts", out var effortArray) &&
                effortArray.ValueKind == JsonValueKind.Array)
            {
                foreach (var effort in effortArray.EnumerateArray())
                {
                    if (effort.ValueKind == JsonValueKind.String)
                    {
                        var value = effort.GetString()?.Trim() ?? "";
                        if (value.Length > 0 && seenEfforts.Add(value))
                        {
                            efforts.Add(value);
                        }
                    }
                }
            }

            var priceText = "Pricing unknown — not free. The gateway did not supply per-token prices.";
            if (model.TryGetProperty("pricing", out var pricing) &&
                pricing.ValueKind == JsonValueKind.Object &&
                pricing.TryGetProperty("known", out var known) &&
                known.ValueKind == JsonValueKind.True)
            {
                var currency = GetString(pricing, "currency") ?? "currency not reported";
                var input = GetString(pricing, "inputPerMillion") ?? "not reported";
                var output = GetString(pricing, "outputPerMillion") ?? "not reported";
                priceText = $"Known pricing: {currency} {input} input / {output} output per 1M tokens.";
                var notes = GetString(pricing, "notes");
                if (!string.IsNullOrWhiteSpace(notes))
                {
                    priceText += $" {notes}";
                }
            }
            else if (model.TryGetProperty("free", out var free) && free.ValueKind == JsonValueKind.True)
            {
                priceText = "Gateway marks this model free; no per-token prices were supplied.";
            }

            var executorId = GetString(model, "executorId") ?? "";
            var connectionId = GetString(model, "connectionId") ?? "";
            var providerId = GetString(model, "providerId") ?? "";
            var modelId = GetString(model, "modelId") ?? "";
            var missing = new List<string>();
            if (string.IsNullOrWhiteSpace(executorId)) missing.Add("executor");
            if (string.IsNullOrWhiteSpace(connectionId)) missing.Add("connection");
            if (string.IsNullOrWhiteSpace(providerId)) missing.Add("provider");
            if (string.IsNullOrWhiteSpace(modelId)) missing.Add("model");
            if (efforts.Count == 0) missing.Add("reasoning effort");
            var unavailableReason = missing.Count > 0 ? $"missing {string.Join(", ", missing)}" : null;

            var label = GetString(model, "label");
            var display = $"{executorId} / {modelId}";
            if (!string.IsNullOrWhiteSpace(label))
            {
                display += $" — {label}";
            }
            if (unavailableReason is not null)
            {
                display += $" (unavailable: {unavailableReason})";
            }

            result.Add(new ModelChoice
            {
                ExecutorId = executorId,
                ConnectionId = connectionId,
                ProviderId = providerId,
                ModelId = modelId,
                ReasoningEfforts = efforts.ToArray(),
                PriceText = priceText,
                UnavailableReason = unavailableReason,
                Display = display
            });
        }
        return result;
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
            JsonValueKind.True => "true",
            JsonValueKind.False => "false",
            _ => null
        };
    }

    private void TryCreate()
    {
        if (_model.SelectedItem is not ModelChoice choice)
        {
            MessageBox.Show(this, "Choose a model explicitly. No model is preselected.", "WorkBuddy",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        if (choice.UnavailableReason is not null)
        {
            MessageBox.Show(this,
                $"This model cannot be used ({choice.UnavailableReason}). Choose an available model with advertised reasoning efforts.",
                "WorkBuddy", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        if (_reasoning.SelectedItem is not string reasoning)
        {
            MessageBox.Show(this, "Choose a reasoning effort explicitly. No effort is preselected.", "WorkBuddy",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        if (string.IsNullOrWhiteSpace(_title.Text) || string.IsNullOrWhiteSpace(_objective.Text) ||
            string.IsNullOrWhiteSpace(_workspace.Text))
        {
            MessageBox.Show(this, "Title, objective and workspace are required.", "WorkBuddy",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        if (!_confirm.Checked)
        {
            MessageBox.Show(this,
                "Confirm your explicit model, reasoning effort and pricing review before creating the task.",
                "WorkBuddy", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }

        var scope = _scope.Text.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (scope.Length == 0)
        {
            scope = ["**"];
        }

        Contract = new Dictionary<string, object?>
        {
            ["title"] = _title.Text.Trim(),
            ["objective"] = _objective.Text.Trim(),
            ["workspace"] = _workspace.Text.Trim(),
            ["scope"] = scope,
            ["execution"] = new Dictionary<string, object?>
            {
                ["executorId"] = choice.ExecutorId,
                ["connectionId"] = choice.ConnectionId,
                ["providerId"] = choice.ProviderId,
                ["modelId"] = choice.ModelId,
                ["reasoningEffort"] = reasoning
            }
        };
        DialogResult = DialogResult.OK;
    }
}

internal static class WorkspaceChoiceReader
{
    public static List<string> LoadSuggestions(JsonElement? root)
    {
        var result = new List<string>();
        if (root is not { ValueKind: JsonValueKind.Object } value)
        {
            return result;
        }
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        AddArray(value, "roots", result, seen);
        AddArray(value, "taskWorkspaces", result, seen);
        return result;
    }

    private static void AddArray(JsonElement root, string property, List<string> result, HashSet<string> seen)
    {
        if (!root.TryGetProperty(property, out var array) || array.ValueKind != JsonValueKind.Array)
        {
            return;
        }
        foreach (var item in array.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
            {
                continue;
            }
            var path = item.GetString()?.Trim();
            if (!string.IsNullOrWhiteSpace(path) && seen.Add(path))
            {
                result.Add(path);
            }
        }
    }
}

internal sealed class ConfirmStopForm : Form
{
    private readonly TextBox _note = new() { Text = "Confirmed from desktop workbench" };
    private readonly CheckBox _checked = new()
    {
        AutoSize = true,
        Text = "I verified that the executor attempt is no longer running."
    };

    public string Note => string.IsNullOrWhiteSpace(_note.Text) ? "Confirmed from desktop workbench" : _note.Text.Trim();

    public ConfirmStopForm()
    {
        Text = "Confirm executor stop";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ClientSize = new Size(470, 190);
        Font = new Font("Segoe UI", 9F);

        var noteLabel = new Label { Text = "Evidence note", AutoSize = true, Location = new Point(14, 14) };
        _note.Location = new Point(14, 36);
        _note.Width = 430;
        _checked.Location = new Point(14, 72);
        var ok = new Button { Text = "Confirm stop", Width = 110, Location = new Point(230, 132) };
        var cancel = new Button
        {
            Text = "Cancel", Width = 90, Location = new Point(350, 132), DialogResult = DialogResult.Cancel
        };
        ok.Click += (_, _) =>
        {
            if (!_checked.Checked)
            {
                MessageBox.Show(this,
                    "Confirm that the executor attempt is not running before recording this stop.",
                    "WorkBuddy", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            DialogResult = DialogResult.OK;
        };
        Controls.AddRange([noteLabel, _note, _checked, ok, cancel]);
        AcceptButton = ok;
        CancelButton = cancel;
    }
}

internal sealed class ResumeForm : Form
{
    private readonly TextBox _input = new() { Multiline = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Fill };

    public string Input => _input.Text;

    public ResumeForm(string taskId, string? attemptId)
    {
        Text = "Resume task with input";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ClientSize = new Size(580, 360);
        Font = new Font("Segoe UI", 9F);

        var prompt = new Label
        {
            Text = $"Task {taskId} (attempt {attemptId ?? "unknown"}) is waiting for input. Input is required.",
            Dock = DockStyle.Top,
            AutoSize = true,
            Padding = new Padding(12, 10, 12, 4)
        };
        var host = new Panel { Dock = DockStyle.Fill, Padding = new Padding(12, 4, 12, 4) };
        host.Controls.Add(_input);

        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            FlowDirection = FlowDirection.RightToLeft,
            Height = 44,
            Padding = new Padding(8)
        };
        var cancel = new Button { Text = "Cancel", Width = 90, DialogResult = DialogResult.Cancel };
        var ok = new Button { Text = "Resume", Width = 100 };
        ok.Click += (_, _) =>
        {
            if (string.IsNullOrWhiteSpace(_input.Text))
            {
                MessageBox.Show(this, "Enter the input for the waiting executor.", "WorkBuddy",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            DialogResult = DialogResult.OK;
        };
        buttons.Controls.Add(cancel);
        buttons.Controls.Add(ok);

        Controls.Add(host);
        Controls.Add(prompt);
        Controls.Add(buttons);
        AcceptButton = ok;
        CancelButton = cancel;
    }
}

internal sealed class ReviewForm : Form
{
    private readonly ComboBox _verdict = new() { DropDownStyle = ComboBoxStyle.DropDownList, Dock = DockStyle.Fill };
    private readonly TextBox _summary = new() { Multiline = true, ScrollBars = ScrollBars.Vertical, Dock = DockStyle.Fill };
    private readonly TextBox _reviewer = new() { Text = "desktop-user", MaxLength = 120, Dock = DockStyle.Fill };
    private readonly CheckBox _independent = new()
    {
        AutoSize = true,
        Checked = true,
        Text = "Independent review — I did not produce this attempt's work."
    };

    public string Verdict => _verdict.SelectedItem as string ?? "";
    public string Summary => _summary.Text.Trim();
    public string Reviewer => _reviewer.Text.Trim();
    public bool Independent => _independent.Checked;

    public ReviewForm(string taskId, string? attemptId)
    {
        Text = "Submit review";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ClientSize = new Size(620, 500);
        Font = new Font("Segoe UI", 9F);

        _verdict.Items.AddRange(["passed", "failed"]);
        _verdict.SelectedIndex = -1;
        _summary.MaxLength = 4000;

        var table = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 2,
            Padding = new Padding(12),
            AutoScroll = true
        };
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 110));
        table.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        Controls.Add(table);

        var info = new Label
        {
            Text = $"Task {taskId} · attempt {attemptId ?? "unknown"}. Submitting a review changes the task revision.",
            AutoSize = true,
            MaximumSize = new Size(560, 0)
        };
        AddRow(table, "", info, 42);
        AddRow(table, "Verdict", _verdict);
        AddRow(table, "Summary", _summary, 230);
        AddRow(table, "Reviewer", _reviewer);
        AddRow(table, "", _independent, 34);
        AddRow(table, "", new Label
        {
            Text = "Acceptance requires the latest review to be independent and passed, with all checks passed.",
            AutoSize = true,
            MaximumSize = new Size(560, 0),
            ForeColor = SystemColors.GrayText
        }, 40);

        var buttons = new FlowLayoutPanel
        {
            Dock = DockStyle.Bottom,
            FlowDirection = FlowDirection.RightToLeft,
            Padding = new Padding(8),
            Height = 48
        };
        var cancel = new Button { Text = "Cancel", Width = 90, DialogResult = DialogResult.Cancel };
        var submit = new Button { Text = "Submit review", Width = 120 };
        submit.Click += (_, _) =>
        {
            if (_verdict.SelectedItem is not string)
            {
                MessageBox.Show(this, "Choose passed or failed explicitly.", "WorkBuddy",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (string.IsNullOrWhiteSpace(_summary.Text))
            {
                MessageBox.Show(this, "Enter a review summary.", "WorkBuddy",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (string.IsNullOrWhiteSpace(_reviewer.Text))
            {
                MessageBox.Show(this, "Enter the reviewer identity.", "WorkBuddy",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            DialogResult = DialogResult.OK;
        };
        buttons.Controls.Add(cancel);
        buttons.Controls.Add(submit);
        Controls.Add(buttons);
        AcceptButton = submit;
        CancelButton = cancel;
    }

    private static void AddRow(TableLayoutPanel table, string label, Control control, int height = 32)
    {
        var row = table.RowCount++;
        table.RowStyles.Add(new RowStyle(SizeType.Absolute, height));
        table.Controls.Add(new Label { Text = label, AutoSize = true, Anchor = AnchorStyles.Left }, 0, row);
        control.Dock = DockStyle.Fill;
        table.Controls.Add(control, 1, row);
    }
}

internal sealed class ReasonForm : Form
{
    private readonly TextBox _reason = new() { Dock = DockStyle.Fill, Text = "cancelled_from_desktop" };
    private readonly string _fallback;

    public string Reason => string.IsNullOrWhiteSpace(_reason.Text) ? _fallback : _reason.Text.Trim();

    public ReasonForm(string title, string prompt, string initialText, string fallback)
    {
        _fallback = fallback;
        _reason.Text = initialText;
        Text = title;
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ClientSize = new Size(520, 180);
        Font = new Font("Segoe UI", 9F);

        var label = new Label { Text = prompt, AutoSize = true, Location = new Point(14, 14) };
        _reason.Location = new Point(14, 42);
        _reason.Width = 490;
        var ok = new Button { Text = "Continue", Width = 100, Location = new Point(290, 120) };
        var cancel = new Button
        {
            Text = "Cancel", Width = 90, Location = new Point(400, 120), DialogResult = DialogResult.Cancel
        };
        ok.Click += (_, _) => DialogResult = DialogResult.OK;
        Controls.AddRange([label, _reason, ok, cancel]);
        AcceptButton = ok;
        CancelButton = cancel;
    }
}

internal sealed class TextDialog : Form
{
    public TextDialog(string title, string text)
    {
        Text = title;
        StartPosition = FormStartPosition.CenterParent;
        ClientSize = new Size(760, 560);
        Font = new Font("Segoe UI", 9F);
        var box = new TextBox
        {
            Dock = DockStyle.Fill,
            Multiline = true,
            ReadOnly = true,
            ScrollBars = ScrollBars.Both,
            WordWrap = false,
            Font = new Font("Consolas", 9F),
            Text = text
        };
        var close = new Button { Text = "Close", Dock = DockStyle.Bottom, Height = 36, DialogResult = DialogResult.OK };
        Controls.Add(box);
        Controls.Add(close);
        AcceptButton = close;
        CancelButton = close;
    }
}
