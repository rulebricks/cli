import React from "react";
import { Box, Text, render, useInput } from "ink";
import SelectInput from "ink-select-input";

type Choice = { label: string; value: string };

export function pickChoice(title: string, items: Choice[]): Promise<string | null> {
  return new Promise((resolve) => {
    const finish = (value: string | null) => {
      clear();
      unmount();
      resolve(value);
    };
    const { clear, unmount } = render(<ChoicePicker title={title} items={items} onSelect={finish} />);
  });
}

function ChoicePicker({
  title,
  items,
  onSelect,
}: {
  title: string;
  items: Choice[];
  onSelect: (value: string | null) => void;
}) {
  useInput((input, key) => {
    if (key.escape) {
      onSelect(null);
    }
  });

  return (
    <Box flexDirection="column" marginY={1}>
      <Text bold>{title}</Text>
      <Box marginTop={1} flexDirection="column">
        <SelectInput
          items={items}
          onSelect={(item) => onSelect(item.value)}
          limit={10}
          indicatorComponent={() => null}
          itemComponent={({ isSelected, label }) => (
            <Text color={isSelected ? "cyan" : undefined}>
              {isSelected ? "❯ " : "  "}
              {label}
            </Text>
          )}
        />
      </Box>
      <Box marginTop={1}>
        <Text color="gray" dimColor>
          ↑/↓ to navigate • Enter to select • Esc to cancel
        </Text>
      </Box>
    </Box>
  );
}
