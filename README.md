# SongDNA

SongDNA finds music that sounds similar across regions and collections, using the audio itself. It compares traditional sound features with two pretrained models, MERT and CLAP, and checks their recommendations against human similarity ratings.

[Try the web app](https://songdna-listen.rounakbanik.chatgpt.site) · [Read the report](output/pdf/songdna_report.pdf)

The repository contains **eight project notebooks (`01`–`08`)**, plus [`00_environment.ipynb`](00_environment.ipynb) for installing packages. Other main folders are:

- [`app/`](app/): the music discovery web app. See its [README](app/README.md) for setup and usage.
- [`report/`](report/): the IEEE-format report's LaTeX source and figure.
- [`data/`](data/): datasets, prepared audio, and cached features and model outputs.
- [`output/`](output/): generated files, including the report PDF.

Read the notebooks in numerical order. MERT and CLAP are used with their existing pretrained weights; neither is trained or fine-tuned in this project.

1. **[01_data.ipynb](01_data.ipynb)** — Downloads the NHS2 vocal recordings and selects a 200-recording discovery library spanning 39 regions. Also loads CCMSim, a separate benchmark containing human ratings of how similar pairs of recordings sound.

2. **[02_audio_processing.ipynb](02_audio_processing.ipynb)** — Converts clips to a single audio channel, keeps ten seconds, and prepares the sample rates needed by each method. Saves the processed audio and shows example waveforms and spectrograms.

3. **[03_acoustic_baseline.ipynb](03_acoustic_baseline.ipynb)** — Summarizes each clip's tone quality (timbre), pitch content, and rhythm as 131 numerical features. Compares these features to recommend similar recordings, providing a simple baseline for the neural models.

4. **[04_mert.ipynb](04_mert.ipynb)** — Introduces MERT, a pretrained model for understanding music from audio. Each clip goes in as two five-second segments and becomes one **768-number embedding**: a numerical summary of the recording. Comparing these embeddings produces recommendations, which are compared with the acoustic baseline.

5. **[05_clap.ipynb](05_clap.ipynb)** — Introduces CLAP, a model trained to connect audio with text descriptions. Here, only its audio side is used: a ten-second clip becomes a **512-number embedding**. The notebook uses these embeddings to find similar recordings and compares the recommendations with MERT and the baseline.

6. **[06_score_fusion.ipynb](06_score_fusion.ipynb)** — Puts the three methods' similarity scores on a common scale and combines them. The main hybrid uses **20% acoustic features, 50% MERT, and 30% CLAP**. Compares the resulting recommendations and shows how each method contributes.

7. **[07_ccmsim_representations.ipynb](07_ccmsim_representations.ipynb)** — Applies the same three methods to 200 available CCMSim recordings, using their rated 20-second excerpts. Saves similarity scores for 197 human-rated pairs so the methods can be evaluated on the same examples.

8. **[08_final_evaluation.ipynb](08_final_evaluation.ipynb)** — Checks how well each method's rankings agree with human ratings. Measures whether combining methods helps and examines a listening example where MERT and CLAP disagree.
