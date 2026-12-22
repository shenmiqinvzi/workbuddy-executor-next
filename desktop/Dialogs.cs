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
    public string Display { get; init; } = "";

    public override string ToString() => Display;
}

internal sealed class NewTaskForm : Form
{
    private readonly TextBox _title = new();
    private readonly TextBox _objective = new() { Multiline = true, ScrollBars = ScrollBars.Vertical };
    private readonly TextBox _workspace = new();
    private readonly TextBox _scope = new() { Text = "**" };
    private readonly ComboBox _model = new() { DropDownStyle = ComboBoxStyle.DropDownList };
    private readonly TextBox _reasoning = new();
    private readonly Label _pricing = new() { AutoSize = true, MaximumSize = new Size(540, 0) };
    private readonly CheckBox _confirm = new()
    {
        AutoSize = true,
        Text = "I selected this executor/model/reasoning myself and reviewed the displayed pricing."
    };

    public IDictionary<string, object?> Contract { get; private set; } = new Dictionary<string, object?>();

    public NewTaskForm(JsonElement modelsRoot)
    {
        Text = "New task — explicit model selection";
        StartPosition = FormStartPosition.CenterParent;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ClientSize = new Size(620, 540);
        Font = new Font("Segoe UI", 9F);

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

        AddRow(table, "Title", _title);
        AddRow(table, "Objective", _objective, 110);
        AddRow(table, "Workspace", _workspace);
        AddRow(table, "Scope (comma separated)", _scope);

        var choices = ReadModels(modelsRoot);
        foreach (var choice in choices)
        {
            _model.Items.Add(choice);
        }
        _model.SelectedIndex = -1;
        _model.SelectedIndexChanged += (_, _) =>
        {
            if (_model.SelectedItem is ModelChoice selected)
            {
                _reasoning.Text = selected.ReasoningEfforts.FirstOrDefault() ?? "";
                _pricing.Text = selected.PriceText;
            }
        };
        AddRow(table, "Model", _model);
        AddRow(table, "Reasoning effort", _reasoning);
        AddRow(table, "Pricing", _pricing);
        AddRow(table, "", _confirm);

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
            if (model.TryGetProperty("reasoningEfforts", out var effortArray) &&
                effortArray.ValueKind == JsonValueKind.Array)
            {
                foreach (var effort in effortArray.EnumerateArray())
                {
                    if (effort.ValueKind == JsonValueKind.String)
                    {
                        efforts.Add(effort.GetString() ?? "");
                    }
                }
            }

            var priceText = "pricing unknown (not represented as free)";
            if (model.TryGetProperty("pricing", out var pricing) &&
                pricing.ValueKind == JsonValueKind.Object &&
                pricing.TryGetProperty("known", out var known) &&
                known.ValueKind == JsonValueKind.True)
            {
                var currency = GetString(pricing, "currency") ?? "?";
                var input = GetString(pricing, "inputPerMillion");
                var output = GetString(pricing, "outputPerMillion");
                priceText = $"known: {currency} {input ?? "?"} input / {output ?? "?"} output per 1M tokens";
            }

            var executorId = GetString(model, "executorId") ?? "";
            var modelId = GetString(model, "modelId") ?? "";
            result.Add(new ModelChoice
            {
                ExecutorId = executorId,
                ConnectionId = GetString(model, "connectionId") ?? "",
                ProviderId = GetString(model, "providerId") ?? "",
                ModelId = modelId,
                ReasoningEfforts = efforts.ToArray(),
                PriceText = priceText,
                Display = $"{executorId} / {modelId} — {priceText}"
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
        if (string.IsNullOrWhiteSpace(_title.Text) || string.IsNullOrWhiteSpace(_objective.Text) ||
            string.IsNullOrWhiteSpace(_workspace.Text) || string.IsNullOrWhiteSpace(_reasoning.Text))
        {
            MessageBox.Show(this, "Title, objective, workspace and reasoning effort are required.", "WorkBuddy",
                MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        if (!_confirm.Checked)
        {
            MessageBox.Show(this, "Confirm your explicit selection and pricing review before creating the task.",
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
                ["reasoningEffort"] = _reasoning.Text.Trim()
            }
        };
        DialogResult = DialogResult.OK;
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
        var cancel = new Button { Text = "Cancel", Width = 90, Location = new Point(350, 132), DialogResult = DialogResult.Cancel };
        ok.Click += (_, _) =>
        {
            if (!_checked.Checked)
            {
                MessageBox.Show(this, "Confirm that the executor attempt is not running before recording this stop.",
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
