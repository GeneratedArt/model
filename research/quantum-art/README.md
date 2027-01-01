# Quantum-walk interference art

Issue [#219](https://github.com/GeneratedArt/model/issues/219). **Interference Loom** is an original CPU-rendered comparison of a coherent discrete two-state walk, a classical walk with the same transition probabilities and a decorative wave. It models ideal unitary evolution in binary64 arithmetic. The decorative panel is an intensity composition.

The coin is a unitary reflection with a bounded angle and conjugate off-diagonal phase. A step applies the coin, then sends state 0 left and state 1 right. Allocation covers the causal support of the requested steps, with no wrap. A sample is a final-position shot from the frozen probability distribution. The shot report gives marginal Wilson 95% intervals. Relative phase of coin 1 against coin 0 drives hue only where both amplitudes are measurable in the chosen visualization. Intensity uses total position probability.

```bash
pnpm test research/quantum-art
python3 -B research/quantum-art/src/study.py /tmp/interference-loom --steps 56 --coin-phase 0.5 --seed 3361
```

The exact first-four-step reference enumerates Hadamard paths using integer amplitudes and rational probabilities. At step four the centre has probability 1/8 versus 3/8 after replacing coherence with classical transitions. The tests also check parity, finite support, norm, global phase invariance, singular phase masking and final-shot replay. Invalid coin matrices and undersized lattices fail before evolution.

Edit the declared coin, initial mix and phase, sample budget or seed. Restore the earlier controls to reproduce the artwork. Hardware, advantage and certified randomness claims are outside the evidence.

[Quantum-walk coin example](https://nvidia.github.io/cuda-q-academic/quick-start-to-quantum/interactive_widget/quantum-walk-coin-flip.html)
